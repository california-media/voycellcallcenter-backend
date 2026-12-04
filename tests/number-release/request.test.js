// Press time: release preview, release request, keep number, fee refund when the superadmin removes it.
// Run: node tests/number-release/request.test.js
const S = require("./_setup");
const { connect, check, done, stubs, makeCompany, makeSuperadmin, makePurchasedNumber, makePbxNumber, mongoose } = S;
const User = require("../../models/userModel");
const DIDAssignment = require("../../models/DIDAssignment");
const DIDTransaction = require("../../models/DIDTransaction");
const Notification = require("../../models/Notification");
const NumberRenewal = require("../../models/NumberRenewal");
const renewal = require("../../services/numberRenewalService");
const release = require("../../services/numberReleaseService");
const didlogic = require("../../services/didlogicService");
const credits = require("../../controllers/creditsController");
const { getCompanyNumbers, digitsOf } = require("../../services/companyNumbers");
const { getReleasePreview, requestRelease, keepNumber } = release;
// After the requires: the DIDLogic API path is on (a cancel shows in stubs.releaseCalls);
// scheduling stays off (SCHEDULING_ON is read at load).
process.env.AWS_LAMBDA_FUNCTION_NAME = "test";

const DL = "48000000001";     // on DIDLogic
const NDL = "971500000001";   // not on DIDLogic
const DL_PAID = new Date("2026-12-13T00:00:00Z");
const REMOVAL = new Date("2026-12-12T12:00:00Z"); // DL_PAID − 12h
const T0 = "2026-11-20T00:00:00Z";                // first run: records created
const NOW = new Date("2026-11-21T00:00:00Z");     // press time
const TERM_START = new Date("2026-01-10T00:00:00Z"); // 12-month term → ends 10 Jan 2027
const monthsLeft = 1; // removal 12 Dec 2026 → term ends 10 Jan 2027: one started month
const fee = 4 * monthsLeft;
const plus = (date, ms) => new Date(new Date(date).getTime() + ms);

const run = (cid, when) => renewal.runCompanyRenewals(cid, { now: new Date(when) });
const recOf = (cid, num) => NumberRenewal.findOne({ companyAdminId: cid, number: num }).lean();
const owns = async (cid, num) => (await getCompanyNumbers(cid)).some((n) => digitsOf(n.number) === num);
const creditsOf = async (id) => (await User.findById(id).lean()).creditBalance;
const txns = (userId, type) => DIDTransaction.countDocuments({ userId, type });
const setAddedAt = (userId, num, date) =>
  User.updateOne({ _id: userId, "assignedExtensions.PBX_TELEPHONE": num }, { $set: { "assignedExtensions.$.addedAt": new Date(date) } });

// Fresh stubs: DL on DIDLogic, paid until DL_PAID; optional 12-month minimum term
function resetStubs({ term = false } = {}) {
  stubs.reset();
  stubs.paidUntil = new Map([[DL, DL_PAID]]);
  stubs.masterDids = [{ number: DL, commitment_months: term ? 12 : null }];
  stubs.releaseResult = { dids: [{ number: DL }] };
}

// Company with one DIDLogic number (record made at T0, removal/renewal at REMOVAL)
async function didlogicCompany(opts = {}, numberOpts = {}) {
  const co = await makeCompany(opts);
  await makePurchasedNumber(co.admin, DL, numberOpts);
  await run(co.admin._id, T0);
  return co;
}
const termCompany = (opts = {}) => didlogicCompany(opts, { assignedAt: TERM_START });

// Company with one superadmin-added non-DIDLogic number, renewing on the 25th
async function localCompany(opts = {}, monthlyPrice = 4) {
  const co = await makeCompany(opts);
  await makePbxNumber(co.admin, NDL, { monthlyPrice });
  await setAddedAt(co.admin._id, NDL, "2026-06-25T00:00:00Z");
  await run(co.admin._id, T0);
  return co;
}

(async () => {
  await connect("nr_request");
  const sa = await makeSuperadmin();
  let rec, r;

  // ── DIDLogic number, no minimum term ───────────────────────────────────────
  console.log("DIDLogic number, scheduled release");
  resetStubs();
  const A = await didlogicCompany();
  const aid = A.admin._id;
  const p = await getReleasePreview(aid, DL, NOW);
  check("preview DIDLogic: scheduled at renewal time", p.preview.removeAt.toISOString() === "2026-12-12T12:00:00.000Z" && !p.preview.immediate && p.preview.isDidlogic);
  check("preview: no minimum term → no fee", p.ok && p.preview.fee === null && p.preview.number === DL);
  r = await requestRelease(aid, `+${DL}`, NOW); // number as it comes from the URL
  rec = await recOf(aid, DL);
  check("request: releasing, no charge", rec.releaseRequestedAt && rec.status === "active" && stubs.charges.length === 0);
  check("request result: removal time, no fee",
    r.ok && r.immediate === false && r.removeAt.getTime() === REMOVAL.getTime() && r.fee === null && r.isDidlogic === true);
  check("DIDLogic number: kept until removal, superadmin not told, not cancelled yet",
    (await owns(aid, DL)) && stubs.emails.length === 0 && stubs.releaseCalls.length === 0);
  r = await requestRelease(aid, DL, NOW);
  check("release pressed again → 409", r.status === 409 && r.message === "This number is already being released.");
  check("preview of a releasing number → 409", (await getReleasePreview(aid, DL, NOW)).status === 409);
  r = await keepNumber(aid, DL, REMOVAL);
  check("keep at removal time → refused", r.status === 409 && !!(await recOf(aid, DL)).releaseRequestedAt);

  // ── Double press ───────────────────────────────────────────────────────────
  console.log("double press");
  resetStubs({ term: true });
  const B = await termCompany({ creditBalance: 100 });
  const bid = B.admin._id;
  const results = await Promise.all([requestRelease(bid, DL, NOW), requestRelease(bid, DL, NOW)]);
  check("double request charges once", results.filter(r => r.ok).length === 1 && results.find(r => !r.ok).status === 409 && stubs.charges.length <= 1);
  check("double request: one fee, one billing row", stubs.charges.length === 1 && (await txns(bid, "early_return_fee")) === 1);

  // ── Early-return fee paid by credits, then Keep ────────────────────────────
  console.log("fee at press, keep");
  resetStubs({ term: true });
  const C = await termCompany({ creditBalance: 50 });
  const cid = C.admin._id;
  const pc = await getReleasePreview(cid, DL, NOW);
  check("preview shows the fee, charges nothing",
    pc.preview.fee?.months === monthsLeft && pc.preview.fee.amount === fee &&
    pc.preview.fee.commitmentEndsAt.toISOString().startsWith("2027-01-10") && stubs.charges.length === 0);
  const rc = await requestRelease(cid, DL, NOW);
  const txn = await DIDTransaction.findOne({ userId: cid, type: "early_return_fee" }).lean();
  check("fee charged at press", stubs.charges[0].amount === 4 * monthsLeft && txn.type === "early_return_fee" && /^NUM-/.test(txn.invoiceNumber));
  check("fee charge text + billing label",
    stubs.charges[0].description === `Early return fee: +${DL} (1 month of minimum term)` &&
    stubs.charges[0].opts.label === "NUMBER_EARLY_RETURN" && stubs.charges[0].opts.invoiceType === "Early Return Fee");
  rec = await recOf(cid, DL);
  check("fee stored on the record and returned",
    rec.releaseFeeAmount === fee && rec.releaseFeeMethod === "credits" && rc.fee.amount === fee && rc.fee.months === monthsLeft);
  await NumberRenewal.updateOne({ _id: rec._id }, { $set: { warnedForRenewalAt: rec.nextRenewalAt } }); // warned before the release
  const before = await creditsOf(cid);
  const k = await keepNumber(cid, "+48 000 000 001", NOW);
  const kept = await recOf(cid, DL);
  const creditsNow = await creditsOf(cid);
  check("keep → active again, fee refunded to credits", k.ok && k.refunded === fee && !kept.releaseRequestedAt && creditsNow === before + fee);
  const refund = await DIDTransaction.findOne({ userId: cid, type: "early_return_refund" }).lean();
  check("refund in billing history (positive amount, no invoice number)", refund?.amount === fee && !refund.invoiceNumber && refund.number === DL);
  check("keep: fee cleared, renewal warning can show again",
    kept.status === "active" && kept.releaseFeeAmount === 0 && kept.releaseFeeMethod === "" && kept.warnedForRenewalAt === null);
  check("keep a DIDLogic number: superadmin not told", stubs.emails.length === 0);
  r = await keepNumber(cid, DL, NOW);
  check("keep again → refused, no second refund", r.status === 409 && (await creditsOf(cid)) === before + fee && (await txns(cid, "early_return_refund")) === 1);
  const cInfo = (await getCompanyNumbers(cid)).find((n) => digitsOf(n.number) === DL);
  const cAdmin = await User.findById(cid).select("_id role isTestAccount").lean();
  check("kept number renews as normal", (await renewal.processRenewal(kept, cInfo, cAdmin, REMOVAL)).ok && stubs.charges.at(-1).opts.label === "NUMBER_RENEWAL");

  // Fee paid by card → refunded to credits on Keep
  resetStubs({ term: true });
  const C2 = await termCompany();
  const c2 = C2.admin._id;
  await requestRelease(c2, DL, NOW);
  const cardTxn = await DIDTransaction.findOne({ userId: c2, type: "early_return_fee" }).lean();
  check("card fee: billing row linked to its invoice", cardTxn?.invoiceId === "in_test" && (await recOf(c2, DL)).releaseFeeMethod === "card");
  const k2 = await keepNumber(c2, DL, NOW);
  check("card-paid fee refunded to credits on keep", k2.refunded === fee && (await creditsOf(c2)) === fee);

  // ── Test account ───────────────────────────────────────────────────────────
  console.log("test account");
  resetStubs({ term: true });
  const D = await termCompany({ creditBalance: 50 });
  const did = D.admin._id;
  await User.updateOne({ _id: did }, { $set: { isTestAccount: true } });
  const pd = await getReleasePreview(did, DL, NOW);
  r = await requestRelease(did, DL, NOW);
  check("test account: no fee charged", stubs.charges.length === 0);
  check("test account: released, no fee shown", r.ok && r.fee === null && pd.preview.fee === null && !!(await recOf(did, DL)).releaseRequestedAt);

  // ── Fee charge fails ───────────────────────────────────────────────────────
  console.log("fee charge fails");
  resetStubs({ term: true });
  stubs.cardResult = { paid: false, reason: "Card declined." };
  const E = await termCompany();
  const eid = E.admin._id;
  const id = (await recOf(eid, DL))._id;
  r = await requestRelease(eid, DL, NOW);
  check("fee charge fails → nothing changes", r.status === 402 && !(await NumberRenewal.findById(id)).releaseRequestedAt);
  rec = await recOf(eid, DL);
  check("402 gives the reason", r.message === "Couldn't charge the early return fee: Card declined. Add credits or update your card and try again.");
  check("failed fee: no billing row, no fee on record, still owned, not cancelled",
    (await txns(eid, "early_return_fee")) === 0 && rec.releaseFeeAmount === 0 && rec.status === "active" &&
    (await owns(eid, DL)) && stubs.releaseCalls.length === 0 && stubs.emails.length === 0);

  // ── Non-DIDLogic number ────────────────────────────────────────────────────
  console.log("non-DIDLogic number");
  resetStubs();
  const F = await localCompany({ companyName: "Gulf Co" });
  const fid = F.admin._id;
  const pf = await getReleasePreview(fid, NDL, NOW);
  check("preview non-DIDLogic: removal at its renewal, no fee",
    !pf.preview.isDidlogic && pf.preview.removeAt.toISOString() === "2026-11-25T00:00:00.000Z" && pf.preview.fee === null);
  r = await requestRelease(fid, NDL, NOW);
  check("non-DIDLogic request → superadmin emailed + bell", stubs.emails.at(-1).subject.includes("wants to cancel"));
  check("wants-to-cancel copy (email + bell)",
    stubs.emails.at(-1).body.includes(`Gulf Co wants to cancel +${NDL}. Their paid time ends 25 Nov 2026.`) &&
    (await Notification.countDocuments({ userId: sa._id, description: `Gulf Co wants to cancel +${NDL}. Their paid time ends 25 Nov 2026.` })) === 1);
  check("non-DIDLogic releasing: still owned, calls allowed",
    r.ok && !r.immediate && r.isDidlogic === false && (await owns(fid, NDL)) && !(await renewal.isNumberStopped(fid, NDL)));
  const kf = await keepNumber(fid, NDL, NOW);
  check("keep non-DIDLogic → superadmin told",
    kf.ok && kf.refunded === 0 && stubs.emails.at(-1).body.includes(`Gulf Co changed their mind and is keeping +${NDL}.`) &&
    (await Notification.countDocuments({ userId: sa._id, description: `Gulf Co changed their mind and is keeping +${NDL}.` })) === 1);
  r = await keepNumber(fid, NDL, NOW);
  check("keep a number that is not being released → 409", r.status === 409 && r.message === "This number is not being released.");

  // ── Stopped number ─────────────────────────────────────────────────────────
  console.log("stopped number");
  resetStubs();
  const G = await didlogicCompany();
  const gid = G.admin._id;
  await NumberRenewal.updateOne({ companyAdminId: gid, number: DL }, { $set: { status: "stopped", stoppedAt: REMOVAL, lastAttemptAt: REMOVAL } });
  const pg = await getReleasePreview(gid, DL, plus(REMOVAL, 60 * 60 * 1000));
  check("preview stopped: immediate, no removal date", pg.preview.immediate === true && pg.preview.removeAt === null);
  r = await requestRelease(gid, DL, plus(REMOVAL, 60 * 60 * 1000));
  check("stopped number → immediate", r.immediate === true);
  rec = await recOf(gid, DL);
  check("stopped DIDLogic number removed and cancelled at press",
    rec.status === "released" && !(await owns(gid, DL)) && stubs.releaseCalls.length === 1 && stubs.charges.length === 0);

  // Number back on the company but its record still says released (not synced yet)
  await makePurchasedNumber(G.admin, DL);
  check("released record → 404", (await requestRelease(gid, DL, plus(REMOVAL, 2 * 60 * 60 * 1000))).status === 404);

  // Immediate release whose removal can't take the record lock: the engine finishes it
  resetStubs();
  const G2 = await didlogicCompany();
  const g2 = G2.admin._id;
  await NumberRenewal.updateOne({ companyAdminId: g2, number: DL }, { $set: { status: "stopped", stoppedAt: REMOVAL, lastAttemptAt: REMOVAL } });
  const origMaster = didlogic.getMasterDIDs;
  didlogic.getMasterDIDs = async () => { // runs after the claim: a renewal run grabs the lock meanwhile
    await NumberRenewal.updateOne({ companyAdminId: g2, number: DL }, { $set: { processing: true, processingAt: new Date() } });
    return { dids: stubs.masterDids };
  };
  const g2Press = plus(REMOVAL, 60 * 60 * 1000);
  r = await requestRelease(g2, DL, g2Press);
  didlogic.getMasterDIDs = origMaster;
  rec = await recOf(g2, DL);
  check("immediate release, lock busy: still claimed, not removed yet",
    r.ok && r.immediate && rec.status === "stopped" && !!rec.releaseRequestedAt && stubs.releaseCalls.length === 0);
  await NumberRenewal.updateOne({ _id: rec._id }, { $set: { processing: false } });
  await run(g2, plus(g2Press, renewal.LOCK_MS));
  check("…and the engine removes it once the request settles", (await recOf(g2, DL)).status === "released" && stubs.releaseCalls.length === 1);

  // ── Free numbers (no renewal record) ───────────────────────────────────────
  console.log("free numbers");
  resetStubs();
  const H = await localCompany({ companyName: "Gulf Co" }, 0);
  const hid = H.admin._id;
  check("setup: free number has no renewal record", !(await recOf(hid, NDL)));
  r = await requestRelease(hid, NDL, NOW);
  check("free non-DIDLogic → immediate", r.immediate === true);
  rec = await recOf(hid, NDL);
  check("free non-DIDLogic → blocked, superadmin told to remove it",
    rec?.status === "waiting_removal" && (await renewal.isNumberStopped(hid, NDL)) && (await owns(hid, NDL)) &&
    stubs.emails.at(-1).body.includes(`+${NDL} (Gulf Co) paid time ended today — remove it from the company and cancel it with the provider.`));
  check("free non-DIDLogic: no 'wants to cancel' (removal is now)", !stubs.emails.some((e) => e.subject.includes("wants to cancel")));
  r = await requestRelease(hid, NDL, NOW);
  check("waiting for removal → 409", r.status === 409 && r.message === "This number is already being released.");
  check("keep while waiting for removal → refused", (await keepNumber(hid, NDL, NOW)).status === 409);

  resetStubs();
  const I = await didlogicCompany({}, { monthlyPrice: 0 });
  const iid = I.admin._id;
  check("setup: free DIDLogic number has no renewal record", !(await recOf(iid, DL)));
  r = await requestRelease(iid, DL, NOW);
  check("free DIDLogic → paid-until − 12h", r.removeAt.toISOString() === "2026-12-12T12:00:00.000Z");
  rec = await recOf(iid, DL);
  check("free DIDLogic: record holds the releasing state",
    rec.releaseRequestedAt && rec.status === "active" && rec.anchorSource === "didlogic" && rec.nextRenewalAt.getTime() === REMOVAL.getTime() &&
    (await owns(iid, DL)) && stubs.releaseCalls.length === 0);
  await run(iid, "2026-11-22T00:00:00Z");
  check("free releasing record survives a renewal run", !!(await recOf(iid, DL))?.releaseRequestedAt);

  resetStubs();
  stubs.paidUntil = new Map([[DL, new Date("2026-11-21T06:00:00Z")]]); // paid time ends in 6h (< 12h)
  const I2 = await didlogicCompany({}, { monthlyPrice: 0 });
  const i2 = I2.admin._id;
  r = await requestRelease(i2, DL, NOW);
  check("free DIDLogic, paid-until within 12h → immediate, removed", r.immediate === true && (await recOf(i2, DL)).status === "released" && !(await owns(i2, DL)));

  resetStubs();
  const I3 = await didlogicCompany({}, { monthlyPrice: 0 });
  const i3 = I3.admin._id;
  const freeTwice = await Promise.all([requestRelease(i3, DL, NOW), requestRelease(i3, DL, NOW)]);
  check("free number pressed twice: one record, one 409",
    freeTwice.filter((x) => x.ok).length === 1 && freeTwice.find((x) => !x.ok)?.status === 409 &&
    (await NumberRenewal.countDocuments({ companyAdminId: i3, number: DL })) === 1);

  // ── DIDLogic can't be read ─────────────────────────────────────────────────
  console.log("DIDLogic unreadable");
  resetStubs();
  const J = await didlogicCompany();
  const jid = J.admin._id;
  didlogic.getMasterDIDs = async () => { throw new Error("DIDLogic down"); };
  const origLog = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args.join(" ")); // the expected "DIDLogic unreadable" logs
  let pj, rLocal;
  try {
    pj = await getReleasePreview(jid, DL, NOW);
    r = await requestRelease(jid, DL, NOW);
    const fLocal = await localCompany();
    rLocal = await requestRelease(fLocal.admin._id, NDL, NOW);
  } finally {
    didlogic.getMasterDIDs = origMaster;
    console.error = origLog;
  }
  check("getMasterDIDs fails → 503", r.status === 503);
  check("503: copy, preview also 503, nothing claimed, logged",
    r.message === "Couldn't check this number with the provider. Try again in a minute." && pj.status === 503 &&
    !(await recOf(jid, DL)).releaseRequestedAt && stubs.charges.length === 0 &&
    logged.length === 2 && logged.every((l) => l.includes("DIDLogic unreadable")));
  check("non-DIDLogic number doesn't need DIDLogic", rLocal.ok);

  // ── Renewal lock ───────────────────────────────────────────────────────────
  console.log("renewal lock");
  resetStubs();
  const K = await didlogicCompany();
  const kid = K.admin._id;
  await NumberRenewal.updateOne({ companyAdminId: kid, number: DL }, { $set: { processing: true, processingAt: new Date() } });
  r = await requestRelease(kid, DL, NOW);
  check("processing lock → 409", r.status === 409);
  check("lock: copy, nothing claimed", r.message === "Renewal in progress, try again in a minute." && !(await recOf(kid, DL)).releaseRequestedAt);
  await NumberRenewal.updateOne({ companyAdminId: kid, number: DL }, { $set: { processingAt: plus(new Date(), -renewal.LOCK_MS - 60 * 1000) } });
  check("stale lock (run that died) doesn't block release", (await requestRelease(kid, DL, NOW)).ok);

  // A renewal run takes the lock after the press read the record, before its claim
  resetStubs();
  const K2 = await didlogicCompany();
  const k2id = K2.admin._id;
  const origPaidUntil = didlogic.getPaidUntilDates;
  didlogic.getPaidUntilDates = async () => {
    await NumberRenewal.updateOne({ companyAdminId: k2id, number: DL }, { $set: { processing: true, processingAt: new Date() } });
    return stubs.paidUntil;
  };
  r = await requestRelease(k2id, DL, NOW);
  didlogic.getPaidUntilDates = origPaidUntil;
  check("lock taken just before the claim → 409, nothing claimed",
    r.status === 409 && r.message === "Renewal in progress, try again in a minute." && !(await recOf(k2id, DL)).releaseRequestedAt);

  // Renewal goes through between the page read and the claim (edge 2) → removal at the NEXT renewal
  resetStubs();
  const Q = await didlogicCompany();
  const qid = Q.admin._id;
  const NEXT = new Date("2027-01-12T12:00:00Z");
  didlogic.getPaidUntilDates = async () => {
    await NumberRenewal.updateOne({ companyAdminId: qid, number: DL }, { $set: { lastRenewedAt: REMOVAL, nextRenewalAt: NEXT } });
    return stubs.paidUntil;
  };
  r = await requestRelease(qid, DL, plus(REMOVAL, 60 * 1000)); // renewal was due when the press started
  didlogic.getPaidUntilDates = origPaidUntil;
  check("renewal went through during the press → removal at the next renewal",
    r.ok && !r.immediate && r.removeAt.getTime() === NEXT.getTime() && (await owns(qid, DL)));

  // ── Main number, unknown number ────────────────────────────────────────────
  console.log("refusals");
  resetStubs();
  const M = await makeCompany();
  const mid = M.admin._id;
  await User.updateOne({ _id: mid }, { $set: { "PBXDetails.PBX_TELEPHONE": `+${NDL}` } });
  const pm = await getReleasePreview(mid, NDL, NOW);
  r = await requestRelease(mid, NDL, NOW);
  check("main number can't be released",
    pm.status === 400 && r.status === 400 && r.message === "The main number can't be released." && !(await recOf(mid, NDL)));
  r = await requestRelease(aid, "+1 555 0100", NOW);
  check("number not in the company → 404",
    r.status === 404 && (await getReleasePreview(aid, "15550100", NOW)).status === 404 && (await keepNumber(aid, "15550100", NOW)).status === 404);

  // ── Keep vs removal ────────────────────────────────────────────────────────
  console.log("keep vs removal");
  resetStubs({ term: true });
  const O = await termCompany({ creditBalance: 50 });
  const oid = O.admin._id;
  await requestRelease(oid, DL, NOW);
  rec = await recOf(oid, DL);
  await NumberRenewal.updateOne({ _id: rec._id }, { $set: { processing: true, processingAt: new Date() } }); // removal running
  r = await keepNumber(oid, DL, NOW);
  check("keep while the removal holds the lock → refused, no refund",
    r.status === 409 && !!(await recOf(oid, DL)).releaseRequestedAt && (await creditsOf(oid)) === 50 - fee);
  await NumberRenewal.updateOne({ _id: rec._id }, { $set: { processing: false } });
  const [ko, ro] = await Promise.all([keepNumber(oid, DL, plus(REMOVAL, -60 * 1000)), release.processDueRelease(rec, stubs.paidUntil, REMOVAL)]);
  rec = await recOf(oid, DL);
  const oCredits = await creditsOf(oid);
  const keptWon = ko.ok && ro === null && rec.status === "active" && (await owns(oid, DL)) && stubs.releaseCalls.length === 0 && oCredits === 50;
  const removedWon = !ko.ok && ko.status === 409 && ro === "removed" && rec.status === "released" && oCredits === 50 - fee;
  check("Keep racing removal: exactly one wins", keptWon !== removedWon);

  resetStubs({ term: true });
  const O2 = await termCompany({ creditBalance: 50 });
  const o2 = O2.admin._id;
  await requestRelease(o2, DL, NOW);
  await keepNumber(o2, DL, NOW);
  check("removal time after a Keep → nothing removed",
    (await release.processDueRelease(await recOf(o2, DL), stubs.paidUntil, REMOVAL)) === null && (await owns(o2, DL)) && stubs.releaseCalls.length === 0);

  // Keep lands while the press is still charging the fee → fee refunded, release cancelled
  resetStubs({ term: true });
  const P = await termCompany({ creditBalance: 50 });
  const pid = P.admin._id;
  const origCharge = credits.chargeCreditsOrCard;
  let keptMid;
  credits.chargeCreditsOrCard = async (...args) => {
    const pay = await origCharge(...args);
    keptMid = await keepNumber(pid, DL, NOW);
    return pay;
  };
  r = await requestRelease(pid, DL, NOW);
  credits.chargeCreditsOrCard = origCharge;
  rec = await recOf(pid, DL);
  check("Keep during the fee charge: release cancelled, fee refunded once",
    keptMid?.ok && r.status === 409 && (await creditsOf(pid)) === 50 && !rec.releaseRequestedAt && rec.releaseFeeAmount === 0 &&
    (await txns(pid, "early_return_refund")) === 1);

  // ── A fee already on the record is never charged again ─────────────────────
  console.log("fee already held");
  // A grace removal took the fee, then died before removing: stopped record holding the fee
  resetStubs({ term: true });
  const W = await termCompany({ creditBalance: 50 });
  const wid = W.admin._id;
  await NumberRenewal.updateOne({ companyAdminId: wid, number: DL },
    { $set: { status: "stopped", stoppedAt: REMOVAL, lastAttemptAt: REMOVAL, releaseFeeAmount: fee, releaseFeeMethod: "credits" } });
  const wPress = plus(REMOVAL, 60 * 60 * 1000);
  const pw = await getReleasePreview(wid, DL, wPress);
  r = await requestRelease(wid, DL, wPress);
  rec = await recOf(wid, DL);
  check("fee already on a stopped record → not charged again, removed",
    pw.preview.fee === null && r.ok && r.immediate && r.fee === null && stubs.charges.length === 0 &&
    rec.status === "released" && rec.releaseFeeAmount === fee && (await creditsOf(wid)) === 50);

  // Active record holding a fee: it stands as this release's fee, and Keep refunds it once
  resetStubs({ term: true });
  const W2 = await termCompany({ creditBalance: 50 });
  const w2 = W2.admin._id;
  await NumberRenewal.updateOne({ companyAdminId: w2, number: DL }, { $set: { releaseFeeAmount: fee, releaseFeeMethod: "credits" } });
  r = await requestRelease(w2, DL, NOW);
  const k3 = await keepNumber(w2, DL, NOW);
  check("held fee stands as the release's fee: no second charge, Keep refunds it once",
    r.ok && r.fee === null && stubs.charges.length === 0 && k3.refunded === fee &&
    (await creditsOf(w2)) === 50 + fee && (await txns(w2, "early_return_refund")) === 1);

  // Record from before the release fields existed (no releaseFeeAmount): fee charged and stored
  resetStubs({ term: true });
  const Y = await termCompany({ creditBalance: 50 });
  const yid = Y.admin._id;
  await NumberRenewal.collection.updateOne({ companyAdminId: yid, number: DL }, { $unset: { releaseFeeAmount: "", releaseFeeMethod: "" } });
  r = await requestRelease(yid, DL, NOW);
  rec = await recOf(yid, DL);
  check("record without the fee field: fee charged once and stored",
    r.ok && r.fee?.amount === fee && stubs.charges.length === 1 && rec.releaseFeeAmount === fee && !!rec.releaseRequestedAt);

  // Keep takes the fee off the record in the same write that ends the release: a later write
  // failing can't leave a kept (non-releasing) record holding a fee
  resetStubs({ term: true });
  const X = await termCompany({ creditBalance: 50 });
  const xid = X.admin._id;
  await requestRelease(xid, DL, NOW);
  const origFindOneAndUpdate = NumberRenewal.findOneAndUpdate;
  let fouCalls = 0;
  NumberRenewal.findOneAndUpdate = function (...args) {
    if (++fouCalls > 1) throw new Error("db down");
    return origFindOneAndUpdate.apply(this, args);
  };
  let kx;
  try {
    kx = await keepNumber(xid, DL, NOW);
  } catch (err) {
    kx = err;
  } finally {
    NumberRenewal.findOneAndUpdate = origFindOneAndUpdate;
  }
  rec = await recOf(xid, DL);
  check("Keep zeroes the fee in the write that ends the release",
    kx.ok && kx.refunded === fee && !rec.releaseRequestedAt && rec.releaseFeeAmount === 0 && rec.releaseFeeMethod === "" &&
    (await creditsOf(xid)) === 50);

  // Crediting the refund fails → logged with number + amount (to credit by hand); the record
  // still holds no fee, and the next release charges its own fee once
  resetStubs({ term: true });
  const X2 = await termCompany({ creditBalance: 50 });
  const x2 = X2.admin._id;
  await requestRelease(x2, DL, NOW);
  const origUserUpdate = User.updateOne;
  const origErr = console.error;
  const x2Logged = [];
  User.updateOne = function () { throw new Error("db down"); }; // the credits $inc
  console.error = (...args) => x2Logged.push(args.join(" "));
  let kx2;
  try {
    kx2 = await keepNumber(x2, DL, NOW);
  } finally {
    User.updateOne = origUserUpdate;
    console.error = origErr;
  }
  rec = await recOf(x2, DL);
  check("failed refund credit: logged for a hand fix, no fee left on the kept record",
    kx2.ok && kx2.refunded === 0 && !rec.releaseRequestedAt && rec.releaseFeeAmount === 0 && (await creditsOf(x2)) === 50 - fee &&
    x2Logged.length === 1 && x2Logged[0].includes(`+${DL} $${fee}`) && x2Logged[0].includes("credit it by hand"));
  r = await requestRelease(x2, DL, NOW);
  check("release again after that → its own fee, charged once",
    r.ok && r.fee?.amount === fee && stubs.charges.length === 2 && (await recOf(x2, DL)).releaseFeeAmount === fee);

  // ── Superadmin removes a releasing number (edge 4) ─────────────────────────
  console.log("admin removal");
  resetStubs({ term: true });
  const L = await termCompany({ creditBalance: 50 });
  const lid = L.admin._id;
  await requestRelease(lid, DL, NOW);
  const lBefore = await creditsOf(lid);
  check("setup: fee charged", lBefore === 50 - fee && (await recOf(lid, DL)).releaseFeeAmount === fee);
  await DIDAssignment.updateOne({ companyAdminId: lid, number: DL }, { $set: { status: "available", companyAdminId: null } });
  const lNumbers = await getCompanyNumbers(lid);
  await Promise.all([
    renewal.syncCompanyRenewals(lid, lNumbers, stubs.paidUntil, NOW),
    renewal.syncCompanyRenewals(lid, lNumbers, stubs.paidUntil, NOW),
  ]);
  const creditsAfterTwoSyncs = await creditsOf(lid);
  const refundTxns = await txns(lid, "early_return_refund");
  check("admin removal refunds fee once", creditsAfterTwoSyncs === lBefore + fee && refundTxns === 1 && stubs.releaseCalls.length === 0);
  check("admin removal: record dropped", !(await recOf(lid, DL)));

  // The record changes between the sync's read and its delete (an engine removal racing the
  // superadmin's): the delete and the refund only happen if, at that moment, it is still
  // unlocked and not released
  const origDelete = NumberRenewal.findOneAndDelete;
  const raceSync = async (cid, change) => {
    NumberRenewal.findOneAndDelete = function (...args) {
      return { lean: async () => { await NumberRenewal.updateOne({ companyAdminId: cid, number: DL }, { $set: change }); return origDelete.apply(NumberRenewal, args).lean(); } };
    };
    try {
      await renewal.syncCompanyRenewals(cid, await getCompanyNumbers(cid), stubs.paidUntil, NOW);
    } finally {
      NumberRenewal.findOneAndDelete = origDelete;
    }
  };
  const takenOff = async () => {
    resetStubs({ term: true });
    const co = await termCompany({ creditBalance: 50 });
    await requestRelease(co.admin._id, DL, NOW);
    await DIDAssignment.updateOne({ companyAdminId: co.admin._id, number: DL }, { $set: { status: "released", companyAdminId: null } });
    return co.admin._id;
  };
  const r1 = await takenOff();
  await raceSync(r1, { status: "released", releasedAt: NOW, cancelPending: true, cancelNextAt: NOW });
  rec = await recOf(r1, DL);
  check("released by the engine meanwhile → not deleted, fee not refunded",
    rec?.status === "released" && rec.cancelPending && rec.releaseFeeAmount === fee && (await creditsOf(r1)) === 50 - fee &&
    (await txns(r1, "early_return_refund")) === 0);
  const r2 = await takenOff();
  await raceSync(r2, { processing: true, processingAt: new Date() });
  rec = await recOf(r2, DL);
  check("locked by a run meanwhile → skipped this time, fee not refunded",
    !!rec && rec.releaseFeeAmount === fee && (await creditsOf(r2)) === 50 - fee && (await txns(r2, "early_return_refund")) === 0);
  await NumberRenewal.updateOne({ _id: rec._id }, { $set: { processing: false } });
  await renewal.syncCompanyRenewals(r2, await getCompanyNumbers(r2), stubs.paidUntil, NOW);
  check("…next sync drops it and refunds once",
    !(await recOf(r2, DL)) && (await creditsOf(r2)) === 50 && (await txns(r2, "early_return_refund")) === 1);

  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  done();
})().catch((e) => { console.error(e); process.exit(1); });
