// Removal time: releasing numbers removed / blocked, DIDLogic cancel retries, unpaid after grace.
// Run: node tests/number-release/removal.test.js
const S = require("./_setup");
const { connect, check, done, stubs, makeCompany, makeSuperadmin, makePurchasedNumber, makePbxNumber, mongoose } = S;
const User = require("../../models/userModel");
const DIDAssignment = require("../../models/DIDAssignment");
const DIDLogicSettings = require("../../models/DIDLogicSettings");
const DIDTransaction = require("../../models/DIDTransaction");
const Notification = require("../../models/Notification");
const NumberRenewal = require("../../models/NumberRenewal");
const renewal = require("../../services/numberRenewalService");
const release = require("../../services/numberReleaseService");
const { getCompanyNumbers, digitsOf } = require("../../services/companyNumbers");
const { runCompanyRenewals, processRenewal, nextEventAt, isNumberStopped, renewNow } = renewal;
// After the requires: the DIDLogic API path is on; scheduling stays off (SCHEDULING_ON is read at load).
process.env.AWS_LAMBDA_FUNCTION_NAME = "test";

const DL = "48000000001";     // on DIDLogic
const NDL = "971500000001";   // not on DIDLogic
const DL_PAID = new Date("2026-12-13T00:00:00Z");
const REMOVAL = new Date("2026-12-12T12:00:00Z"); // DL_PAID − 12h
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const T0 = "2026-11-20T00:00:00Z"; // first run: records created
const plus = (date, ms) => new Date(new Date(date).getTime() + ms);

const run = (cid, when) => runCompanyRenewals(cid, { now: new Date(when) });
const recOf = (cid, num) => NumberRenewal.findOne({ companyAdminId: cid, number: num }).lean();
const owns = async (cid, num) => (await getCompanyNumbers(cid)).some((n) => digitsOf(n.number) === num);
const bell = (userId, title) => Notification.findOne({ userId, title }).lean();
const bells = (userId, title) => Notification.countDocuments({ userId, title });
const leanAdmin = (id) => User.findById(id).select("_id role isTestAccount").lean();
const setGrace = (days) => DIDLogicSettings.updateOne({ key: "global" }, { $set: { renewalGraceDays: days } }, { upsert: true });
const warn = (code) => ({ dids: [], warnings: [{ code, number: DL }] });
const markReleasing = (cid, num, extra = {}) =>
  NumberRenewal.updateOne({ companyAdminId: cid, number: num }, { $set: { releaseRequestedAt: new Date(T0), ...extra } });
const setAddedAt = (userId, num, date) =>
  User.updateOne({ _id: userId, "assignedExtensions.PBX_TELEPHONE": num }, { $set: { "assignedExtensions.$.addedAt": new Date(date) } });

// Company with one DIDLogic number (renewal record made at T0, removal/renewal at REMOVAL)
async function didlogicCompany(opts = {}, numberOpts = {}) {
  const co = await makeCompany(opts);
  await makePurchasedNumber(co.admin, DL, numberOpts);
  await run(co.admin._id, T0);
  return co;
}

// Company with one superadmin-added non-DIDLogic number, renewing on the 25th
async function localCompany(opts = {}, monthlyPrice = 4) {
  const co = await makeCompany(opts);
  await makePbxNumber(co.admin, NDL, { monthlyPrice });
  await setAddedAt(co.admin._id, NDL, "2026-06-25T00:00:00Z");
  return co;
}

(async () => {
  await connect("nr_removal");
  const sa = await makeSuperadmin();
  let rec;

  // ── A. DIDLogic number released by the company ─────────────────────────────
  console.log("A. DIDLogic number released by the company");
  stubs.reset();
  stubs.paidUntil = new Map([[DL, DL_PAID]]);
  const A = await makeCompany({ withAgent: true });
  const aid = A.admin._id;
  const aDid = await makePurchasedNumber(A.admin, DL, { agentId: A.agent._id });
  await User.updateOne({ _id: A.agent._id }, { $set: { assignedCallerNumbers: [DL] } });
  await run(aid, T0);
  rec = await recOf(aid, DL);
  check("setup: removal time = paid-until − 12h", rec.nextRenewalAt.getTime() === REMOVAL.getTime());
  await markReleasing(aid, DL);
  rec = await recOf(aid, DL);
  const aAdmin = await leanAdmin(aid);
  const aInfo = (await getCompanyNumbers(aid)).find((n) => digitsOf(n.number) === DL);

  check("renewal skipped while releasing",
    (await processRenewal(rec, aInfo, aAdmin, new Date("2026-12-12T12:00:01Z"))).reason === "not_due" && stubs.charges.length === 0);
  check("nextEventAt = removal time, no warning", nextEventAt(rec, aAdmin, null).getTime() === rec.nextRenewalAt.getTime());

  await run(aid, "2026-12-08T12:00:00Z"); // inside the 5-day warning window
  check("no renewal warning while releasing", (await Notification.countDocuments({ userId: aid, title: /renews in/ })) === 0);

  await run(aid, plus(REMOVAL, -60 * 1000));
  check("before removal time: still on company, no charge", (await owns(aid, DL)) && stubs.charges.length === 0);

  stubs.releaseResult = warn("cancellation_failed");
  await run(aid, REMOVAL);
  rec = await recOf(aid, DL);
  const agentAfter = await User.findById(A.agent._id).lean();
  const stillAssigned = (await owns(aid, DL)) || agentAfter.assignedCallerNumbers.includes(DL);
  check("at removal: DIDLogic number off company + agents", !stillAssigned && rec.status === "released");
  check("DIDAssignment released (not back on sale)", (await DIDAssignment.findById(aDid._id)).status === "released");
  check("no renewal charge at removal", stubs.charges.length === 0);
  check("cancel called once at removal", stubs.releaseCalls.length === 1 && stubs.releaseCalls[0][0] === DL);
  check("cancel fails → retry booked +1h",
    rec.cancelPending && rec.cancelAttempts === 1 && rec.cancelNextAt.getTime() === REMOVAL.getTime() + HOUR &&
    rec.cancelLastError === "cancellation_failed");
  const removedBell = await bell(aid, `Number +${DL} removed`);
  check("company told: number removed", removedBell?.description === `You released +${DL}. It has been removed from your account.`);
  check("nextEventAt = next cancel try", nextEventAt(rec, aAdmin, null).getTime() === REMOVAL.getTime() + HOUR);

  await run(aid, plus(REMOVAL, 30 * 60 * 1000));
  check("no cancel retry before its time", stubs.releaseCalls.length === 1);

  stubs.releaseResult = warn("insufficient_funds");
  await renewal.runNumberRenewalJob({ now: plus(REMOVAL, HOUR) });
  check("all-companies job retries a pending cancel (company has no numbers left)", stubs.releaseCalls.length === 2);
  await Promise.all([run(aid, plus(REMOVAL, 2 * HOUR)), run(aid, plus(REMOVAL, 2 * HOUR))]);
  check("two runs at a retry time: one cancel try", stubs.releaseCalls.length === 3 && (await recOf(aid, DL)).cancelAttempts === 3);
  for (let h = 3; h <= 4; h++) await run(aid, plus(REMOVAL, h * HOUR));
  rec = await recOf(aid, DL);
  check("5 failures → gave up, superadmin told",
    rec.cancelAttempts === 5 && !rec.cancelPending && stubs.releaseCalls.length === 5 && stubs.emails.at(-1).subject.includes("Could not cancel"));
  check("gave-up copy",
    stubs.emails.at(-1).body.includes(`Could not cancel +${DL} on DIDLogic after 5 tries (insufficient_funds). Cancel it by hand.`));
  check("insufficient_funds adds top-up hint", stubs.emails.at(-1).body.includes("Also add money to the DIDLogic account."));
  check("superadmin bell for gave-up", (await Notification.countDocuments({ userId: sa._id, title: /Could not cancel/ })) === 1);
  await run(aid, plus(REMOVAL, 6 * HOUR));
  check("no tries after giving up", stubs.releaseCalls.length === 5 && nextEventAt(await recOf(aid, DL), aAdmin, null) === null);

  // ── B. Two runs at the same moment; DIDLogic says not_in_inventory ─────────
  console.log("B. two runs at once, not_in_inventory");
  stubs.reset();
  stubs.paidUntil = new Map([[DL, DL_PAID]]);
  const B = await didlogicCompany();
  const bid = B.admin._id;
  await markReleasing(bid, DL);
  stubs.releaseResult = warn("not_in_inventory");
  await Promise.all([run(bid, REMOVAL), run(bid, REMOVAL)]);
  rec = await recOf(bid, DL);
  check("two runs at once: removed once, one bell", rec.status === "released" && (await bells(bid, `Number +${DL} removed`)) === 1);
  check("not_in_inventory → done, no retry", !rec.cancelPending && stubs.releaseCalls.length === 1);
  await run(bid, plus(REMOVAL, HOUR));
  check("not_in_inventory: still one call an hour later", stubs.releaseCalls.length === 1);

  // ── C. Non-DIDLogic number released by the company ─────────────────────────
  console.log("C. non-DIDLogic number released by the company");
  stubs.reset();
  const C = await localCompany({ companyName: "Gulf Co" });
  const cid = C.admin._id;
  await run(cid, T0);
  rec = await recOf(cid, NDL);
  const cRemoval = rec.nextRenewalAt;
  check("setup: local renewal on the 25th", cRemoval.toISOString() === "2026-11-25T00:00:00.000Z");
  await markReleasing(cid, NDL);
  await run(cid, cRemoval);
  rec = await recOf(cid, NDL);
  check("non-DIDLogic at removal → waiting_removal, blocked, still owned",
    rec.status === "waiting_removal" && (await isNumberStopped(cid, NDL)) && (await owns(cid, NDL)));
  check("company told calls are blocked",
    (await bell(cid, `Calls from +${NDL} are blocked`))?.description === `Your paid time for +${NDL} has ended. Our team will remove it from your account.`);
  check("superadmin told to remove it by hand (email)",
    stubs.emails.at(-1)?.body.includes(`+${NDL} (Gulf Co) paid time ended today — remove it from the company and cancel it with the provider.`));
  check("superadmin bell", (await Notification.countDocuments({ userId: sa._id, description: new RegExp(`^\\+${NDL} \\(Gulf Co\\) paid time ended today`) })) === 1);
  check("non-DIDLogic never sent to DIDLogic", stubs.releaseCalls.length === 0 && stubs.charges.length === 0);
  const cEmails = stubs.emails.length;
  await run(cid, plus(cRemoval, 3 * DAY));
  rec = await recOf(cid, NDL);
  check("waiting_removal: no charge retries", stubs.charges.length === 0 && rec.status === "waiting_removal" && stubs.emails.length === cEmails);
  check("waiting_removal: Pay now refused", (await renewNow(cid, NDL)).status === 400);
  check("waiting_removal: nothing scheduled", nextEventAt(rec, await leanAdmin(cid), 3) === null);
  await User.updateOne({ _id: cid }, { $pull: { assignedExtensions: { PBX_TELEPHONE: NDL } } }); // superadmin removes it
  await run(cid, plus(cRemoval, 4 * DAY));
  check("superadmin removes it → record dropped", !(await NumberRenewal.exists({ companyAdminId: cid, number: NDL })));

  // ── D. Free number being released keeps its record ─────────────────────────
  console.log("D. free number being released");
  stubs.reset();
  const D = await localCompany({}, 0);
  const did = D.admin._id;
  const dInfo = (await getCompanyNumbers(did)).find((n) => digitsOf(n.number) === NDL);
  await NumberRenewal.create({
    companyAdminId: did, number: NDL, source: "pbx",
    ...renewal.planFor(dInfo, NDL, new Map(), new Date(T0)),
    releaseRequestedAt: new Date(T0),
  });
  await run(did, "2026-11-21T00:00:00Z");
  check("free releasing number: record kept by sync", !!(await recOf(did, NDL))?.releaseRequestedAt);
  await run(did, "2026-11-25T00:00:00Z");
  check("free number at removal → waiting_removal", (await recOf(did, NDL))?.status === "waiting_removal");
  await run(did, "2026-11-26T00:00:00Z");
  check("free waiting_removal number: record kept by sync", (await recOf(did, NDL))?.status === "waiting_removal");

  // ── E. Unpaid after the grace period ───────────────────────────────────────
  console.log("E. unpaid after the grace period");
  await setGrace(3);

  stubs.reset();
  stubs.paidUntil = new Map([[DL, DL_PAID]]);
  stubs.cardResult = { paid: false, reason: "Card declined" };
  stubs.masterDids = [{ number: DL, commitment_months: null }];
  stubs.releaseResult = { dids: [{ number: DL }] };
  const E1 = await didlogicCompany();
  const e1 = E1.admin._id;
  await run(e1, REMOVAL);
  check("setup: renewal not paid → stopped", (await recOf(e1, DL)).status === "stopped");
  await run(e1, plus(REMOVAL, 3 * DAY));
  rec = await recOf(e1, DL);
  check("stopped + grace over, DIDLogic → removed + cancel",
    rec.status === "released" && stubs.releaseCalls.length === 1 && !rec.cancelPending && !(await owns(e1, DL)));
  check("company gets the unpaid wording",
    (await bell(e1, `Number +${DL} removed`))?.description ===
      `The monthly renewal for +${DL} was not paid in time, so the number has been removed from your account.`);
  check("no fee without a minimum term", stubs.charges.every((c) => c.opts?.label === "NUMBER_RENEWAL"));
  check("old 'cancel by hand' reminder gone", (await Notification.countDocuments({ title: `Cancel +${DL} on DIDLogic` })) === 0);

  stubs.reset();
  stubs.cardResult = { paid: false, reason: "Card declined" };
  const E2 = await localCompany({ companyName: "Gulf Co" });
  const e2 = E2.admin._id;
  await run(e2, T0);
  const e2Removal = (await recOf(e2, NDL)).nextRenewalAt;
  await run(e2, e2Removal);
  check("setup: non-DIDLogic renewal not paid → stopped", (await recOf(e2, NDL)).status === "stopped");
  await run(e2, plus(e2Removal, 3 * DAY));
  rec = await recOf(e2, NDL);
  check("stopped + grace over, non-DIDLogic → waiting_removal, not removed",
    rec.status === "waiting_removal" && (await owns(e2, NDL)) && (await isNumberStopped(e2, NDL)));
  check("superadmin told: unpaid past grace",
    stubs.emails.at(-1)?.body.includes(`+${NDL} (Gulf Co) is unpaid past the grace period — remove it from the company and cancel it with the provider.`));
  check("company told calls are blocked (unpaid)", (await bells(e2, `Calls from +${NDL} are blocked`)) === 1);
  check("unpaid non-DIDLogic never sent to DIDLogic", stubs.releaseCalls.length === 0);
  const e2Charges = stubs.charges.length;
  await run(e2, plus(e2Removal, 5 * DAY));
  check("waiting_removal (unpaid): no more charge tries", stubs.charges.length === e2Charges);

  // Early-return fee on an unpaid DIDLogic number: charge fails → superadmin told, still removed
  stubs.reset();
  stubs.paidUntil = new Map([[DL, DL_PAID]]);
  stubs.cardResult = { paid: false, reason: "Card declined." };
  stubs.masterDids = [{ number: DL, commitment_months: 12 }]; // term ends 2027-06-01
  stubs.releaseResult = { dids: [{ number: DL }] };
  const E3 = await didlogicCompany({}, { assignedAt: new Date("2026-06-01T00:00:00Z") });
  const e3 = E3.admin._id;
  await run(e3, REMOVAL);
  await run(e3, plus(REMOVAL, 3 * DAY)); // 2026-12-15 12:00 → 6 months left × $4
  rec = await recOf(e3, DL);
  const feeTry = stubs.charges.find((c) => c.opts?.label === "NUMBER_EARLY_RETURN");
  check("unpaid DIDLogic with minimum term: fee tried", feeTry?.amount === 24 && feeTry.opts.invoiceType === "Early Return Fee");
  check("fee charge fails → superadmin told",
    stubs.emails.at(-1)?.body.includes(`Early return fee for +${DL} (Acme Co) of $24.00 could not be charged: Card declined.`));
  check("fee charge fails → still removed and cancelled", rec.status === "released" && stubs.releaseCalls.length === 1 && rec.releaseFeeAmount === 0);

  // Fee paid from credits; two grace removals at the same moment charge it once
  stubs.reset();
  stubs.masterDids = [{ number: DL, commitment_months: 12 }];
  stubs.releaseResult = { dids: [{ number: DL }] };
  stubs.paidUntil = new Map([[DL, DL_PAID]]);
  const E4 = await didlogicCompany({ creditBalance: 30 }, { assignedAt: new Date("2026-06-01T00:00:00Z") });
  const e4 = E4.admin._id;
  await NumberRenewal.updateOne({ companyAdminId: e4, number: DL }, { $set: { status: "stopped", stoppedAt: REMOVAL } });
  rec = await recOf(e4, DL);
  const graceEnd = plus(REMOVAL, 3 * DAY);
  const outs = await Promise.all([
    release.releaseUnpaidNumber(rec, e4, stubs.paidUntil, graceEnd),
    release.releaseUnpaidNumber(rec, e4, stubs.paidUntil, graceEnd),
  ]);
  rec = await recOf(e4, DL);
  const feeTxn = await DIDTransaction.findOne({ userId: e4, type: "early_return_fee" }).lean();
  check("two grace removals at once: fee charged once, removed once",
    stubs.charges.length === 1 && outs.filter((o) => o === "removed").length === 1 && stubs.releaseCalls.length === 1);
  check("fee paid by credits, in billing history",
    (await User.findById(e4)).creditBalance === 6 && feeTxn?.amount === 24 && /^NUM-/.test(feeTxn.invoiceNumber || ""));
  check("fee stored on the record", rec.status === "released" && rec.releaseFeeAmount === 24 && rec.releaseFeeMethod === "credits");
  // An earlier try charged the fee but did not finish → the retry removes without charging again
  stubs.reset();
  stubs.masterDids = [{ number: DL, commitment_months: 12 }];
  stubs.releaseResult = { dids: [{ number: DL }] };
  stubs.paidUntil = new Map([[DL, DL_PAID]]);
  const E4b = await didlogicCompany({ creditBalance: 30 }, { assignedAt: new Date("2026-06-01T00:00:00Z") });
  const e4b = E4b.admin._id;
  await NumberRenewal.updateOne({ companyAdminId: e4b, number: DL },
    { $set: { status: "stopped", stoppedAt: REMOVAL, releaseFeeAmount: 24, releaseFeeMethod: "credits" } });
  const e4bOut = await release.releaseUnpaidNumber(await recOf(e4b, DL), e4b, stubs.paidUntil, graceEnd);
  check("fee already charged on an unfinished try → not charged again", e4bOut === "removed" && stubs.charges.length === 0);

  // Test account: never charged, but still removed and cancelled
  stubs.reset();
  stubs.masterDids = [{ number: DL, commitment_months: 12 }];
  stubs.releaseResult = { dids: [{ number: DL }] };
  stubs.paidUntil = new Map([[DL, DL_PAID]]);
  const E5 = await didlogicCompany({}, { assignedAt: new Date("2026-06-01T00:00:00Z") });
  const e5 = E5.admin._id;
  await User.updateOne({ _id: e5 }, { $set: { isTestAccount: true } });
  await NumberRenewal.updateOne({ companyAdminId: e5, number: DL }, { $set: { status: "stopped", stoppedAt: REMOVAL } });
  const e5Out = await release.releaseUnpaidNumber(await recOf(e5, DL), e5, stubs.paidUntil, graceEnd);
  check("test account: no fee, still removed and cancelled",
    e5Out === "removed" && stubs.charges.length === 0 && stubs.releaseCalls.length === 1 && !(await owns(e5, DL)));

  // Fee taken but its billing row fails → fee already on the record, so a retry never charges again
  stubs.reset();
  stubs.masterDids = [{ number: DL, commitment_months: 12 }];
  stubs.releaseResult = { dids: [{ number: DL }] };
  stubs.paidUntil = new Map([[DL, DL_PAID]]);
  const E4c = await didlogicCompany({ creditBalance: 60 }, { assignedAt: new Date("2026-06-01T00:00:00Z") });
  const e4c = E4c.admin._id;
  await NumberRenewal.updateOne({ companyAdminId: e4c, number: DL }, { $set: { status: "stopped", stoppedAt: REMOVAL } });
  const origCreate = DIDTransaction.create;
  DIDTransaction.create = async () => { throw new Error("invoice counter down"); };
  const origLog = console.error;
  console.error = () => {}; // the expected "billing row failed" log
  let e4cOut;
  try {
    e4cOut = await release.releaseUnpaidNumber(await recOf(e4c, DL), e4c, stubs.paidUntil, graceEnd);
  } catch (err) {
    e4cOut = err; // a run that dies here is retried by the next run
  } finally {
    DIDTransaction.create = origCreate;
    console.error = origLog;
  }
  rec = await recOf(e4c, DL);
  check("billing row fails after the charge → fee still recorded on the record, removal goes on",
    e4cOut === "removed" && stubs.charges.length === 1 && rec.releaseFeeAmount === 24 && rec.status === "released");
  await NumberRenewal.updateOne({ _id: rec._id }, { $set: { status: "stopped" } }); // as if that run had died here
  await release.releaseUnpaidNumber(await recOf(e4c, DL), e4c, stubs.paidUntil, plus(graceEnd, DAY));
  check("billing row failed → next run does not charge the fee again", stubs.charges.length === 1);

  await setGrace(null);

  // ── J. Release request still in flight, or died part-way ───────────────────
  console.log("J. release request in flight or died");
  stubs.reset();
  stubs.masterDids = [{ number: DL, commitment_months: 12 }];
  stubs.releaseResult = { dids: [{ number: DL }] };
  stubs.paidUntil = new Map([[DL, DL_PAID]]);
  const J = await didlogicCompany({}, { assignedAt: new Date("2026-06-01T00:00:00Z") });
  const jid = J.admin._id;
  const jReq = new Date("2026-12-14T09:00:00Z"); // stopped number released → the request removes it at once
  await NumberRenewal.updateOne({ companyAdminId: jid, number: DL },
    { $set: { status: "stopped", stoppedAt: REMOVAL, lastAttemptAt: REMOVAL, releaseRequestedAt: jReq } });
  rec = await recOf(jid, DL);
  check("grace removal leaves a company-released number to the release flow (no unpaid fee)",
    (await release.releaseUnpaidNumber(rec, jid, stubs.paidUntil, plus(jReq, DAY))) === null && stubs.charges.length === 0);
  check("stopped + request: next event once the request has settled",
    nextEventAt(rec, await leanAdmin(jid), 3).getTime() === jReq.getTime() + renewal.LOCK_MS);
  await run(jid, plus(jReq, 60 * 1000));
  check("stopped, request still in flight: engine waits",
    (await recOf(jid, DL)).status === "stopped" && (await owns(jid, DL)) && stubs.releaseCalls.length === 0 && stubs.charges.length === 0);
  await run(jid, plus(jReq, renewal.LOCK_MS));
  rec = await recOf(jid, DL);
  check("stopped, request died: engine finishes it (removed + cancelled, no fee)",
    rec.status === "released" && !(await owns(jid, DL)) && stubs.releaseCalls.length === 1 && stubs.charges.length === 0 &&
    (await bell(jid, `Number +${DL} removed`))?.description === `You released +${DL}. It has been removed from your account.`);

  stubs.reset();
  stubs.releaseResult = { dids: [{ number: DL }] };
  stubs.paidUntil = new Map([[DL, DL_PAID]]);
  const J2 = await didlogicCompany();
  const j2 = J2.admin._id;
  const j2Req = plus(REMOVAL, 60 * 1000); // pressed just as the renewal fell due (removal = now)
  await markReleasing(j2, DL, { releaseRequestedAt: j2Req });
  check("active, released at the due moment: removal waits for the request to settle",
    nextEventAt(await recOf(j2, DL), await leanAdmin(j2), null).getTime() === j2Req.getTime() + renewal.LOCK_MS);
  await run(j2, plus(j2Req, 60 * 1000));
  check("active, request in flight: not raced, no renewal charge",
    (await recOf(j2, DL)).status === "active" && (await owns(j2, DL)) && stubs.releaseCalls.length === 0 && stubs.charges.length === 0);
  await run(j2, plus(j2Req, renewal.LOCK_MS));
  check("active, request died: removed once settled", (await recOf(j2, DL)).status === "released" && stubs.releaseCalls.length === 1);

  // ── F. Removal time follows DIDLogic's new "Paid until" (edge 3) ───────────
  console.log("F. removal follows the new paid-until");
  stubs.reset();
  stubs.paidUntil = new Map([[DL, DL_PAID]]);
  const F = await didlogicCompany();
  const fid = F.admin._id;
  // Just renewed: DIDLogic's new date not read yet; fee paid at release
  await markReleasing(fid, DL, {
    lastRenewedAt: new Date("2026-11-12T12:00:00Z"),
    awaitingDidlogicAfter: new Date("2026-11-13T00:00:00Z"),
    didlogicCheckAt: new Date("2026-11-13T01:00:00Z"),
    releaseFeeAmount: 8, releaseFeeMethod: "credits",
  });
  const feeBefore = 8;
  stubs.paidUntil = new Map([[DL, new Date("2027-01-13T00:00:00Z")]]);
  await run(fid, "2026-11-21T00:00:00Z");
  const recAfterSync = await recOf(fid, DL);
  check("removal follows new paid-until",
    recAfterSync.nextRenewalAt.toISOString() === "2027-01-12T12:00:00.000Z" && recAfterSync.releaseFeeAmount === feeBefore);
  await run(fid, REMOVAL);
  check("not removed at the old removal time", (await owns(fid, DL)) && (await recOf(fid, DL)).status === "active");

  // ── G. Company gets a released number back ─────────────────────────────────
  console.log("G. re-bought number");
  stubs.reset();
  stubs.paidUntil = new Map([[DL, DL_PAID]]);
  const G = await didlogicCompany();
  const gid = G.admin._id;
  const gReleased = {
    status: "released", releasedAt: new Date(T0), releaseRequestedAt: new Date(T0),
    releaseFeeAmount: 8, releaseFeeMethod: "card",
  };
  // Removed and its DIDLogic cancel finished (here: gave up) days ago
  await NumberRenewal.updateOne({ companyAdminId: gid, number: DL }, {
    $set: { ...gReleased, cancelPending: false, cancelAttempts: 5, cancelNextAt: null, cancelLastError: "insufficient_funds" },
  });
  await run(gid, "2026-11-21T00:00:00Z"); // number is (again) on the company
  const r = await recOf(gid, DL);
  check("re-bought number resets release fields",
    !r.releaseRequestedAt && !r.cancelPending && r.releaseFeeAmount === 0 && r.status === "active" &&
    r.releaseFeeMethod === "" && r.cancelAttempts === 0 && !r.cancelNextAt && r.cancelLastError === "");
  check("re-bought: no DIDLogic cancel", stubs.releaseCalls.length === 0);

  // A numbers list read before a removal finished (it still lists the number) is no re-buy
  const gNumbers = await getCompanyNumbers(gid);
  const gNow = new Date("2026-11-22T00:00:00Z");
  const gPending = { ...gReleased, cancelPending: true, cancelAttempts: 1, cancelNextAt: plus(gNow, HOUR), cancelLastError: "cancellation_failed" };
  await NumberRenewal.updateOne({ companyAdminId: gid, number: DL }, { $set: gPending });
  await renewal.syncCompanyRenewals(gid, gNumbers, stubs.paidUntil, gNow);
  let g = await recOf(gid, DL);
  check("stale list: record with a pending DIDLogic cancel is not reset",
    g.status === "released" && g.cancelPending && g.cancelAttempts === 1 && g.cancelNextAt.getTime() === gPending.cancelNextAt.getTime() &&
    !!g.releaseRequestedAt && g.releaseFeeAmount === 8);
  await NumberRenewal.updateOne({ companyAdminId: gid, number: DL },
    { $set: { releasedAt: plus(gNow, -60 * 1000), cancelPending: false, cancelNextAt: null } }); // removed + cancelled a minute ago
  await renewal.syncCompanyRenewals(gid, gNumbers, stubs.paidUntil, gNow);
  g = await recOf(gid, DL);
  check("stale list: record released within LOCK_MS is not reset", g.status === "released" && !!g.releaseRequestedAt);
  await renewal.syncCompanyRenewals(gid, gNumbers, stubs.paidUntil, plus(gNow, renewal.LOCK_MS));
  check("…a real re-buy after that is reset", (await recOf(gid, DL)).status === "active");

  // ── H. Number dropped off DIDLogic's list before removal ───────────────────
  console.log("H. missing from DIDLogic's list");
  stubs.reset();
  stubs.paidUntil = new Map([[DL, DL_PAID]]);
  const H = await didlogicCompany();
  const hid = H.admin._id;
  await markReleasing(hid, DL);
  stubs.paidUntil = new Map(); // gone from DIDLogic's owned list
  await run(hid, "2026-12-01T00:00:00Z");
  rec = await recOf(hid, DL);
  check("dropped off DIDLogic's list: still DIDLogic, removal time kept",
    rec.anchorSource === "didlogic" && rec.nextRenewalAt.getTime() === REMOVAL.getTime());
  stubs.releaseResult = Object.assign(new Error("422"), { response: { status: 422 } });
  await run(hid, REMOVAL);
  rec = await recOf(hid, DL);
  check("missing from DIDLogic list still removed", rec.status === "released" && !(await owns(hid, DL)) && !rec.cancelPending);

  // ── I. Local backend: DIDLogic is never called ─────────────────────────────
  // (a local run on the real database: the cancel is "not attempted", left for production)
  console.log("I. dry run locally");
  delete process.env.AWS_LAMBDA_FUNCTION_NAME;
  stubs.reset();
  stubs.paidUntil = new Map([[DL, DL_PAID]]);
  stubs.releaseResult = { dids: [{ number: DL }] };
  const I = await didlogicCompany();
  const iid = I.admin._id;
  await markReleasing(iid, DL);
  const iOut = await release.processDueRelease(await recOf(iid, DL), stubs.paidUntil, REMOVAL);
  rec = await recOf(iid, DL);
  check("dry run locally: API not called, cancel still pending, not counted",
    iOut === "removed" && stubs.releaseCalls.length === 0 && rec.status === "released" && rec.cancelPending &&
    rec.cancelAttempts === 0 && rec.cancelLastError === "" && rec.cancelNextAt.getTime() === REMOVAL.getTime() + HOUR);
  await run(iid, plus(REMOVAL, HOUR));
  rec = await recOf(iid, DL);
  check("dry run locally again: still not called or counted, next try booked",
    stubs.releaseCalls.length === 0 && rec.cancelPending && rec.cancelAttempts === 0 &&
    nextEventAt(rec, null, null).getTime() === REMOVAL.getTime() + 2 * HOUR);
  process.env.AWS_LAMBDA_FUNCTION_NAME = "test"; // the production run
  await run(iid, rec.cancelNextAt);
  rec = await recOf(iid, DL);
  check("production run at that time cancels it on DIDLogic",
    stubs.releaseCalls.length === 1 && stubs.releaseCalls[0][0] === DL && !rec.cancelPending && rec.status === "released");

  // ── K. A booked time never fires before its event ──────────────────────────
  console.log("K. booked times");
  const { numberRenewalScheduleTime } = require("../../services/awsScheduler");
  stubs.reset();
  stubs.paidUntil = new Map([[DL, DL_PAID]]);
  stubs.releaseResult = warn("cancellation_failed");
  const K = await didlogicCompany();
  const kid = K.admin._id;
  await markReleasing(kid, DL);
  const kNow = plus(REMOVAL, 250); // removal run at a time with milliseconds
  await run(kid, kNow);
  rec = await recOf(kid, DL);
  const kAt = nextEventAt(rec, null, null);
  check("setup: next cancel try = removal + 1h, with milliseconds", kAt.getTime() === kNow.getTime() + HOUR && kAt.getUTCMilliseconds() === 250);
  const kCut = new Date(Math.floor(kAt.getTime() / 1000) * 1000); // where a booking with its ms cut off fired
  await run(kid, kCut);
  check("a run just before the event does nothing", stubs.releaseCalls.length === 1);
  check("…and that old booking is not kept", renewal.needsBooking({ scheduledFor: kAt }, kAt, kCut.getTime()));
  const kBooked = numberRenewalScheduleTime(kAt, kNow.getTime());
  await run(kid, kBooked);
  check("run at the (rounded-up) booked time makes the try", kBooked >= kAt && stubs.releaseCalls.length === 2 && (await recOf(kid, DL)).cancelAttempts === 2);

  // ── L. Company gone while its DIDLogic cancel is still being retried ───────
  console.log("L. company gone, cancel pending");
  stubs.reset();
  stubs.paidUntil = new Map([[DL, DL_PAID]]);
  stubs.releaseResult = warn("cancellation_failed");
  const L = await didlogicCompany();
  const lid = L.admin._id;
  await markReleasing(lid, DL);
  await run(lid, REMOVAL);
  check("setup: removed, first cancel try failed", (await recOf(lid, DL)).cancelAttempts === 1 && stubs.releaseCalls.length === 1);
  await User.deleteOne({ _id: lid }); // company admin deleted
  stubs.releaseResult = { dids: [{ number: DL }] };
  const lOut = await run(lid, plus(REMOVAL, HOUR));
  rec = await recOf(lid, DL);
  check("company admin gone: cancel retry still runs", lOut.skipped && stubs.releaseCalls.length === 2 && !rec.cancelPending);

  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  done();
})().catch((e) => { console.error(e); process.exit(1); });
