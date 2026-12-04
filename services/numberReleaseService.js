// Releasing (returning) a company phone number: building blocks, removal time (run by the
// renewal engine) and press time (preview / request / keep).
// numberRenewalService is required inside functions only (circular dependency).
const DIDAssignment = require("../models/DIDAssignment");
const DIDTransaction = require("../models/DIDTransaction");
const NumberRenewal = require("../models/NumberRenewal");
const User = require("../models/userModel");
const { getCompanyNumbers, digitsOf } = require("./companyNumbers");

const MAX_CANCEL_ATTEMPTS = 5;
const CANCEL_RETRY_MS = 60 * 60 * 1000;

const round2 = (n) => Math.round(n * 100) / 100;

// Early-return fee: remaining commitment months (a started month counts as full) × monthly price.
// null = nothing to pay.
function estimateEarlyReturnFee({ commitmentMonths, commitmentStart, removeAt, monthlyPrice }) {
  const { addMonthsKeepDay } = require("./numberRenewalService");
  const months = Number(commitmentMonths);
  const price = Number(monthlyPrice);
  if (!months || !(price > 0) || !commitmentStart) return null;
  const commitmentEndsAt = addMonthsKeepDay(commitmentStart, months);
  const removeDate = new Date(removeAt);
  if (commitmentEndsAt <= removeDate) return null;
  let k = 1;
  while (addMonthsKeepDay(removeDate, k) < commitmentEndsAt) k++;
  return { months: k, amount: round2(k * price), commitmentEndsAt };
}

// Cancel one number on DIDLogic. Only runs for real on AWS (local dev shares the database).
async function cancelOnDidlogic(num) {
  if (!process.env.AWS_LAMBDA_FUNCTION_NAME) {
    console.log(`[NumberRelease] would release +${num}`);
    return { ok: true, code: "dry_run" };
  }
  try {
    const res = await require("./didlogicService").releaseNumbers([num]);
    if ((res?.dids || []).some((x) => digitsOf(x.number) === num)) return { ok: true, code: "cancelled" };
    const w = (res?.warnings || []).find((x) => digitsOf(x.number) === num);
    if (!w) return { ok: false, code: "error", message: "No result for this number" };
    if (w.code === "not_in_inventory") return { ok: true, code: "not_in_inventory" };
    if (w.code === "insufficient_funds" || w.code === "cancellation_failed") return { ok: false, code: w.code, message: w.code };
    return { ok: false, code: "error", message: w.code };
  } catch (err) {
    if (err?.response?.status === 422) return { ok: true, code: "not_in_inventory" };
    return { ok: false, code: "error", message: err?.message || "Request failed" };
  }
}

// Take the number off the company: DIDAssignment released, extension / caller-number entries
// pulled from admin + agents, and any default caller that pointed at it cleared.
async function removeNumberFromCompany(companyAdminId, num) {
  const dids = await DIDAssignment.find({ companyAdminId, status: "assigned" }).select("_id number").lean();
  for (const d of dids.filter((x) => digitsOf(x.number) === num)) {
    await DIDAssignment.updateOne(
      { _id: d._id },
      { $set: { status: "released", companyAdminId: null, assignedAt: null, assignedAgentId: null, assignedAgentAt: null } }
    );
  }

  const owners = await User.find({
    $or: [{ _id: companyAdminId }, { createdByWhichCompanyAdmin: companyAdminId }],
  }).select("_id assignedExtensions assignedCallerNumbers defaultCallerDID defaultCallerNumber").lean();
  for (const o of owners) {
    const tels = (o.assignedExtensions || []).map((e) => e.PBX_TELEPHONE).filter((t) => digitsOf(t) === num);
    const callers = (o.assignedCallerNumbers || []).filter((c) => digitsOf(c) === num);
    const clear = {};
    if (o.defaultCallerDID && digitsOf(o.defaultCallerDID) === num) clear.defaultCallerDID = null;
    if (o.defaultCallerNumber && digitsOf(o.defaultCallerNumber) === num) clear.defaultCallerNumber = null;
    if (!tels.length && !callers.length && !Object.keys(clear).length) continue;
    const update = {};
    if (tels.length || callers.length) {
      update.$pull = { assignedExtensions: { PBX_TELEPHONE: { $in: tels } }, assignedCallerNumbers: { $in: [num, ...tels, ...callers] } };
    }
    if (Object.keys(clear).length) update.$set = clear;
    await User.updateOne({ _id: o._id }, update);
  }
}

// When a number's minimum term started. It starts at DIDLogic activation, which we don't read,
// so: the earliest date we know for the number — its DIDAssignment's creation (any status, e.g.
// a pool number bought long before a company got it), assigned date, first charge. null = none.
async function commitmentStartOf(numberInfo, num) {
  const das = await DIDAssignment.find({ number: { $in: [num, `+${num}`] } }).select("createdAt").lean();
  const times = [...das.map((d) => d.createdAt), numberInfo.assignedAt, numberInfo.initialChargeAt]
    .filter(Boolean).map((d) => new Date(d).getTime()).filter((t) => !Number.isNaN(t));
  return times.length ? new Date(Math.min(...times)) : null;
}

// Early-return fee for a number, from DIDLogic's commitment_months. Throws if DIDLogic can't be read.
async function getCommitmentFee(numberInfo, num, removeAt) {
  const res = await require("./didlogicService").getMasterDIDs();
  const did = (res?.dids || []).find((x) => digitsOf(x.number) === num);
  if (!Number(did?.commitment_months)) return null; // no minimum term
  return estimateEarlyReturnFee({
    commitmentMonths: did.commitment_months,
    commitmentStart: await commitmentStartOf(numberInfo, num),
    removeAt,
    monthlyPrice: numberInfo.ourMonthlyPrice,
  });
}

// Bell + one email to every superadmin. Email failure is logged, never thrown.
async function notifySuperadmins(companyAdminId, title, text) {
  const { notify } = require("./numberRenewalService");
  const superadmins = await User.find({ role: "superadmin" }).select("_id email").lean();
  if (!superadmins.length) return;
  await notify(superadmins.map((s) => s._id), companyAdminId, title, text);
  const to = superadmins.map((s) => s.email).filter(Boolean);
  if (!to.length) return; // no superadmin has an email: the bell is all
  try {
    const esc = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    await require("../utils/emailUtils").sendAdminBroadcastEmail({
      to,
      subject: title,
      title,
      body: `<p>${esc(text).replace(/\n/g, "<br>")}</p>`,
    });
  } catch (err) {
    console.error("[NumberRelease] superadmin email failed:", err.message);
  }
}

async function companyNameOf(companyAdminId) {
  const u = await User.findById(companyAdminId).select("email userInfo.companyName").lean();
  return u?.userInfo?.companyName || u?.email || String(companyAdminId);
}

// DIDLogic number = on DIDLogic's owned list, or its record follows DIDLogic's "Paid until"
// (it may have dropped off the list since, e.g. already cancelled there).
const isDidlogicNumber = (rec, paidUntilMap) => paidUntilMap.has(rec.number) || rec.anchorSource === "didlogic";

// Query part: the record's renewal lock is free, or older than LOCK_MS (its run died).
// Lock age is wall-clock time, not the run's `now`.
function lockFree() {
  const { LOCK_MS } = require("./numberRenewalService");
  return { $or: [{ processing: { $ne: true } }, { processingAt: { $lt: new Date(Date.now() - LOCK_MS) } }] };
}

// Same test on a record already read
function lockHeld(rec) {
  const { LOCK_MS } = require("./numberRenewalService");
  return !!rec.processing && !!rec.processingAt && Date.now() - new Date(rec.processingAt).getTime() < LOCK_MS;
}

// Run fn while holding the record's renewal lock (the one processRenewal takes), so a removal
// never overlaps a renewal charge or another run's removal. null = someone else holds it.
async function withRecordLock(rec, fn) {
  const locked = await NumberRenewal.findOneAndUpdate(
    { _id: rec._id, ...lockFree() },
    { $set: { processing: true, processingAt: new Date() } },
    { new: true }
  ).lean();
  if (!locked) return null;
  try {
    return await fn(locked);
  } finally {
    await NumberRenewal.updateOne({ _id: rec._id }, { $set: { processing: false } });
  }
}

// One DIDLogic cancel try for a number already off its company. 5 tries in total, 1 hour apart;
// after the last failure the superadmin cancels it by hand.
// → "done" | "retry" | "gave_up" | "dry_run", or null when another run already took this try.
async function attemptCancel(rec, now = new Date()) {
  const num = rec.number;
  const nextAt = new Date(now.getTime() + CANCEL_RETRY_MS);
  // Claim this try by booking the next one (two runs can hold the same record)
  const claim = await NumberRenewal.updateOne(
    { _id: rec._id, cancelPending: true, cancelNextAt: rec.cancelNextAt ?? null },
    { $set: { cancelNextAt: nextAt } }
  );
  if (!claim.modifiedCount) return null;

  const r = await cancelOnDidlogic(num);
  // Local backend (no DIDLogic calls): nothing was tried. The cancel stays pending with its next
  // try booked (the claim above), not counted, so the production run cancels it.
  if (r.code === "dry_run") {
    console.log(`[NumberRelease] would release +${num} (left pending for production)`);
    return "dry_run";
  }
  if (r.ok) {
    await NumberRenewal.updateOne({ _id: rec._id }, { $set: { cancelPending: false, cancelNextAt: null } });
    return "done";
  }
  const attempts = (rec.cancelAttempts || 0) + 1;
  if (attempts < MAX_CANCEL_ATTEMPTS) {
    await NumberRenewal.updateOne({ _id: rec._id }, { $set: { cancelAttempts: attempts, cancelLastError: r.code } });
    return "retry";
  }
  await NumberRenewal.updateOne(
    { _id: rec._id },
    { $set: { cancelPending: false, cancelAttempts: attempts, cancelNextAt: null, cancelLastError: r.code } }
  );
  const reason = r.code === "error" ? r.message || r.code : r.code;
  await notifySuperadmins(rec.companyAdminId, `Could not cancel +${num} on DIDLogic`,
    `Could not cancel +${num} on DIDLogic after ${MAX_CANCEL_ATTEMPTS} tries (${reason}). Cancel it by hand.` +
    (r.code === "insufficient_funds" ? " Also add money to the DIDLogic account." : ""));
  return "gave_up";
}

// DIDLogic number → off the company and its agents, then cancelled on DIDLogic.
// Other numbers → blocked ("waiting_removal") until the superadmin removes them by hand.
async function removeOrBlock(rec, paidUntilMap, now, { removedText, superadminText }) {
  const { notify } = require("./numberRenewalService");
  const { companyAdminId, number: num } = rec;
  if (isDidlogicNumber(rec, paidUntilMap)) {
    await removeNumberFromCompany(companyAdminId, num);
    const released = await NumberRenewal.findOneAndUpdate(
      { _id: rec._id },
      { $set: { status: "released", releasedAt: now, cancelPending: true, cancelAttempts: 0, cancelNextAt: now, cancelLastError: "" } },
      { new: true }
    ).lean();
    if (released) await attemptCancel(released, now);
    await notify(companyAdminId, companyAdminId, `Number +${num} removed`, removedText);
    return "removed";
  }
  await NumberRenewal.updateOne({ _id: rec._id }, { $set: { status: "waiting_removal" } });
  await notify(companyAdminId, companyAdminId, `Calls from +${num} are blocked`,
    `Your paid time for +${num} has ended. Our team will remove it from your account.`);
  const company = await companyNameOf(companyAdminId);
  await notifySuperadmins(companyAdminId, `Remove +${num} from ${company}`, superadminText(company));
  return "waiting_removal";
}

// Removal time of a number the company released (releasing, or stopped and released right away).
// → "removed" | "waiting_removal", or null when not done (another run holds the record, or it
// is no longer being released).
async function processDueRelease(rec, paidUntilMap, now = new Date()) {
  return withRecordLock(rec, (cur) => {
    if (!cur.releaseRequestedAt || !["active", "stopped"].includes(cur.status)) return null;
    const num = cur.number;
    return removeOrBlock(cur, paidUntilMap, now, {
      removedText: `You released +${num}. It has been removed from your account.`,
      superadminText: (company) =>
        `+${num} (${company}) paid time ended today — remove it from the company and cancel it with the provider.`,
    });
  });
}

// Charge a record's early-return fee (credits first, else saved card). Returns chargeCreditsOrCard's
// result. On success the fee goes on the record FIRST — releaseFeeAmount > 0 is the one "fee
// charged" mark (never charge again, refund from it) — then the billing row, whose failure is
// only logged so it can't abort a run after the money was taken.
// onlyIf = extra condition for putting the fee on the record (a press: its claim still holds).
// stored: false in the result → it didn't hold and the money is on no record; the caller refunds it.
async function chargeEarlyReturnFee(rec, fee, numberInfo, onlyIf = {}) {
  const { companyAdminId, number: num } = rec;
  const description = `Early return fee: +${num} (${fee.months} month${fee.months === 1 ? "" : "s"} of minimum term)`;
  const pay = await require("../controllers/creditsController").chargeCreditsOrCard(
    companyAdminId, fee.amount, description, { label: "NUMBER_EARLY_RETURN", invoiceType: "Early Return Fee" }
  );
  if (!pay.paid) return pay;
  const put = await NumberRenewal.updateOne(
    { _id: rec._id, ...onlyIf },
    { $set: { releaseFeeAmount: fee.amount, releaseFeeMethod: pay.method } }
  );
  const paidBy = pay.method === "card" ? "card" : "credits";
  try {
    await DIDTransaction.create({
      userId: companyAdminId, type: "early_return_fee", amount: fee.amount, number: num,
      didAssignmentId: numberInfo?.source === "purchased" ? numberInfo._id : null,
      countryName: numberInfo?.countryName || "",
      description: `${description} — paid by ${paidBy}`,
      status: "completed",
      invoiceId: pay.invoiceId || null,
    });
  } catch (err) {
    console.error(`[NumberRelease] early-return fee +${num} $${fee.amount} paid by ${paidBy}` +
      `${pay.invoiceId ? ` (${pay.invoiceId})` : ""} but its billing row failed:`, err.message);
  }
  return { ...pay, stored: put.matchedCount > 0 };
}

// Unpaid DIDLogic number cancelled inside its minimum term: pass DIDLogic's early-return fee on.
// DIDLogic unreadable → treated as no fee. A failed charge is reported, never blocks the removal.
async function chargeUnpaidReturnFee(rec, companyAdminId, now) {
  const num = rec.number;
  if (rec.releaseFeeAmount > 0) return; // already charged on an earlier try that didn't finish
  const admin = await User.findById(companyAdminId).select("isTestAccount").lean();
  if (admin?.isTestAccount) return; // test accounts are never charged
  const info = (await getCompanyNumbers(companyAdminId)).find((n) => digitsOf(n.number) === num);
  if (!info) return;
  let fee = null;
  try {
    fee = await getCommitmentFee(info, num, now);
  } catch (err) {
    console.error(`[NumberRelease] early-return fee for +${num} unknown (DIDLogic unreadable):`, err.message);
  }
  if (!(fee?.amount > 0)) return;
  const pay = await chargeEarlyReturnFee(rec, fee, info);
  if (pay.paid) return;
  const company = await companyNameOf(companyAdminId);
  const reason = String(pay.reason || "payment failed").replace(/\.+$/, "");
  await notifySuperadmins(companyAdminId, `Early return fee for +${num} not charged`,
    `Early return fee for +${num} (${company}) of $${fee.amount.toFixed(2)} could not be charged: ${reason}.`);
}

// Still unpaid after the grace period. DIDLogic number: early-return fee (if any), then removed
// and cancelled like a release. Other numbers: blocked until the superadmin removes them.
// → "removed" | "waiting_removal", or null when not done (paid meanwhile, being released by the
// company, or another run holds the record).
async function releaseUnpaidNumber(rec, companyAdminId, paidUntilMap, now = new Date()) {
  return withRecordLock(rec, async (cur) => {
    if (cur.status !== "stopped" || cur.releaseRequestedAt) return null;
    const num = cur.number;
    if (isDidlogicNumber(cur, paidUntilMap)) await chargeUnpaidReturnFee(cur, companyAdminId, now);
    return removeOrBlock(cur, paidUntilMap, now, {
      removedText: `The monthly renewal for +${num} was not paid in time, so the number has been removed from your account.`,
      superadminText: (company) =>
        `+${num} (${company}) is unpaid past the grace period — remove it from the company and cancel it with the provider.`,
    });
  });
}

// ── Fee refund ────────────────────────────────────────────────────────────────

// Put an early-return fee back on the company's credits (also when it was paid by card), with
// its billing row. Callers have already taken the fee off its record (Keep: in the write that
// ends the release; superadmin removal: the record is deleted first, see syncCompanyRenewals),
// so a failed credit is logged (to be credited by hand), never retried. The row's failure is
// only logged: the credits are already back. → true when credited.
async function creditFeeRefund(companyAdminId, num, amount, reason) {
  try {
    await User.updateOne({ _id: companyAdminId }, { $inc: { creditBalance: amount } });
  } catch (err) {
    console.error(`[NumberRelease] early-return fee refund +${num} $${amount} for company ${companyAdminId} ` +
      "NOT credited — credit it by hand:", err.message);
    return false;
  }
  try {
    await DIDTransaction.create({
      userId: companyAdminId, type: "early_return_refund", amount, number: num,
      description: `Early return fee refund: +${num} (${reason}) — added to credits`,
      status: "completed",
    });
  } catch (err) {
    console.error(`[NumberRelease] early-return fee refund +${num} $${amount} credited but its billing row failed:`, err.message);
  }
  return true;
}

// ── Press time: preview, request, keep ────────────────────────────────────────

const NOT_FOUND = { ok: false, status: 404, message: "Number not found in your account." };
const ALREADY_RELEASING = { ok: false, status: 409, message: "This number is already being released." };
const BUSY = { ok: false, status: 409, message: "Renewal in progress, try again in a minute." };
const PROVIDER_DOWN = { ok: false, status: 503, message: "Couldn't check this number with the provider. Try again in a minute." };

const fmtDate = (d) =>
  new Date(d).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric", timeZone: "UTC" });

// Why this record can't be released right now, or null.
function releaseRefusal(rec) {
  if (!rec) return null;
  if (rec.status === "released") return NOT_FOUND;
  if (rec.releaseRequestedAt || rec.status === "waiting_removal") return ALREADY_RELEASING;
  if (lockHeld(rec)) return BUSY;
  return null;
}

// Why this record can't be kept, or null when only its lock was in the way.
function keepRefusal(rec, now) {
  if (!rec || rec.status === "released") return NOT_FOUND;
  if (rec.status === "waiting_removal") return { ok: false, status: 409, message: "This number is waiting to be removed by the admin." };
  if (!rec.releaseRequestedAt) return { ok: false, status: 409, message: "This number is not being released." };
  if (rec.status !== "active" || new Date(rec.nextRenewalAt) <= now) {
    return { ok: false, status: 409, message: "This number is already being removed." };
  }
  return null;
}

// When a release takes effect: its renewal time (the end of the paid time); stopped = nothing
// paid ahead = now. removeAt null = immediate.
function removalOf(rec, now) {
  const at = rec.status === "stopped" ? now : new Date(rec.nextRenewalAt);
  return at <= now ? { immediate: true, removeAt: null } : { immediate: false, removeAt: at };
}

// Renewal record values for a number that has none yet. A free number has no renewal to wait
// for: DIDLogic number → DIDLogic's "Paid until" − 12h (Voycell paid DIDLogic until then), others now.
function newRecordPlan(info, num, paidUntilMap, now) {
  const { planFor, chargeTimeFor } = require("./numberRenewalService");
  const plan = planFor(info, num, paidUntilMap, now);
  if (Number(info.ourMonthlyPrice) > 0) return plan;
  const dl = paidUntilMap.get(num);
  return { ...plan, nextRenewalAt: dl && dl > now ? chargeTimeFor(dl, "didlogic") : now };
}

// What preview and request need about one number, or the refusal.
async function loadForRelease(companyAdminId, num) {
  const info = (await getCompanyNumbers(companyAdminId)).find((n) => digitsOf(n.number) === num);
  if (!info) return NOT_FOUND;
  if (info.isPrimary) return { ok: false, status: 400, message: "The main number can't be released." };
  const rec = await NumberRenewal.findOne({ companyAdminId, number: num }).lean();
  const refusal = releaseRefusal(rec);
  if (refusal) return refusal;
  // DIDLogic's owned list, read fresh (cached list if DIDLogic can't be read)
  const paidUntilMap = await require("./numberRenewalService").loadPaidUntilMap();
  const admin = await User.findById(companyAdminId).select("_id isTestAccount").lean();
  return { ok: true, info, rec, paidUntilMap, admin };
}

// Early-return fee to charge for a release with this removal. DIDLogic numbers only; test
// accounts never pay. A fee already on the record (releaseFeeAmount > 0 = charged, e.g. by a
// grace removal that didn't finish) stands as this release's fee: never charged again.
// Throws when DIDLogic can't be read.
async function releaseFee(ctx, rec, num, isDidlogic, { immediate, removeAt }, now) {
  if (!isDidlogic || ctx.admin?.isTestAccount || rec.releaseFeeAmount > 0) return null;
  return getCommitmentFee(ctx.info, num, immediate ? now : removeAt);
}

// What pressing Release would do: removal time (null = now) and early-return fee (null = none).
async function getReleasePreview(companyAdminId, number, now = new Date()) {
  const num = digitsOf(number);
  const ctx = await loadForRelease(companyAdminId, num);
  if (!ctx.ok) return ctx;
  const rec = ctx.rec || { number: num, status: "active", ...newRecordPlan(ctx.info, num, ctx.paidUntilMap, now) };
  const removal = removalOf(rec, now);
  const isDidlogic = isDidlogicNumber(rec, ctx.paidUntilMap);
  let fee;
  try {
    fee = await releaseFee(ctx, rec, num, isDidlogic, removal, now);
  } catch (err) {
    console.error(`[NumberRelease] release preview +${num}: DIDLogic unreadable:`, err.message);
    return PROVIDER_DOWN;
  }
  return { ok: true, preview: { number: num, isDidlogic, ...removal, fee } };
}

// Company pressed Release. Claims the record (releaseRequestedAt), charges any early-return fee,
// then removes it now (nothing paid ahead) or leaves it to the engine at its removal time.
// A failure before the release is accepted undoes the claim; nothing else has changed.
async function requestRelease(companyAdminId, number, now = new Date()) {
  const { scheduleRecords, getGraceDays } = require("./numberRenewalService");
  const num = digitsOf(number);
  const ctx = await loadForRelease(companyAdminId, num);
  if (!ctx.ok) return ctx;
  const { info, paidUntilMap, admin } = ctx;

  // Claim in one write: a number with no record (free) gets one created already claimed; else
  // one conditional update. Removal time and fee come from the claimed record, so a renewal
  // that went through meanwhile moves the removal to the next renewal (edge 2).
  let claimed = null;
  let created = false;
  if (!ctx.rec) {
    try {
      claimed = (await NumberRenewal.create({
        companyAdminId, number: num, source: info.source === "pbx" ? "pbx" : "purchased",
        ...newRecordPlan(info, num, paidUntilMap, now),
        releaseRequestedAt: now,
      })).toObject();
      created = true;
    } catch (err) {
      if (err.code !== 11000) throw err; // made at the same moment (another press / a page view)
    }
  }
  if (!claimed) {
    claimed = await NumberRenewal.findOneAndUpdate(
      { companyAdminId, number: num, releaseRequestedAt: null, status: { $in: ["active", "stopped"] }, ...lockFree() },
      { $set: { releaseRequestedAt: now } },
      { new: true }
    ).lean();
    if (!claimed) return releaseRefusal(await NumberRenewal.findOne({ companyAdminId, number: num }).lean()) || BUSY;
  }
  const mine = { _id: claimed._id, releaseRequestedAt: now };
  const unclaim = () => (created
    ? NumberRenewal.deleteOne(mine)
    : NumberRenewal.updateOne(mine, { $set: { releaseRequestedAt: null } }));

  const removal = removalOf(claimed, now);
  const isDidlogic = isDidlogicNumber(claimed, paidUntilMap);
  let fee;
  try {
    fee = await releaseFee(ctx, claimed, num, isDidlogic, removal, now);
  } catch (err) {
    console.error(`[NumberRelease] release +${num}: DIDLogic unreadable:`, err.message);
    await unclaim();
    return PROVIDER_DOWN;
  }
  if (fee) {
    // Stored only while this press's claim holds and no fee is on the record (missing field = none)
    const pay = await chargeEarlyReturnFee(claimed, fee, info,
      { releaseRequestedAt: now, releaseFeeAmount: { $not: { $gt: 0 } } });
    if (!pay.paid) {
      await unclaim();
      const reason = String(pay.reason || "payment failed").replace(/\.+$/, "");
      return { ok: false, status: 402, message: `Couldn't charge the early return fee: ${reason}. Add credits or update your card and try again.` };
    }
    // Keep was pressed (or the number taken off) while the fee was being charged: the release
    // is off and this charge is on no record, so give it straight back
    if (!pay.stored) {
      await creditFeeRefund(companyAdminId, num, fee.amount, "release cancelled");
      return { ok: false, status: 409, message: "This number is no longer being released." };
    }
  }

  if (removal.immediate) {
    // null / error = not finished here; the engine finishes it once the request has settled
    try {
      await processDueRelease(claimed, paidUntilMap, now);
    } catch (err) {
      console.error(`[NumberRelease] release +${num}: removal left to the next run:`, err.message);
    }
  } else if (!isDidlogic) {
    const company = await companyNameOf(companyAdminId);
    await notifySuperadmins(companyAdminId, `${company} wants to cancel +${num}`,
      `${company} wants to cancel +${num}. Their paid time ends ${fmtDate(removal.removeAt)}.`);
  }
  const fresh = await NumberRenewal.findById(claimed._id).lean();
  if (fresh) await scheduleRecords(companyAdminId, [fresh], admin, await getGraceDays());
  return { ok: true, ...removal, fee, isDidlogic };
}

// Company changed its mind before the removal time: renews as normal again, fee refunded.
async function keepNumber(companyAdminId, number, now = new Date()) {
  const { loadPaidUntilMap, scheduleRecords, getGraceDays } = require("./numberRenewalService");
  const num = digitsOf(number);
  if (!(await getCompanyNumbers(companyAdminId)).some((n) => digitsOf(n.number) === num)) return NOT_FOUND;
  // One conditional write, never while a removal or renewal run holds the record (a removal
  // takes the lock before it reads the request), so Keep and removal can't both happen. The fee
  // leaves the record in the same write, so a kept number never holds a fee; it is credited after.
  const kept = await NumberRenewal.findOneAndUpdate(
    { companyAdminId, number: num, status: "active", releaseRequestedAt: { $ne: null }, nextRenewalAt: { $gt: now }, ...lockFree() },
    { $set: { releaseRequestedAt: null, warnedForRenewalAt: null, releaseFeeAmount: 0, releaseFeeMethod: "" } },
    { new: false }
  ).lean();
  if (!kept) return keepRefusal(await NumberRenewal.findOne({ companyAdminId, number: num }).lean(), now) || BUSY;

  const held = kept.releaseFeeAmount > 0 ? kept.releaseFeeAmount : 0;
  let refunded = 0;
  if (held && await creditFeeRefund(companyAdminId, num, held, "number kept")) refunded = held;
  if (!isDidlogicNumber(kept, await loadPaidUntilMap())) {
    const company = await companyNameOf(companyAdminId);
    await notifySuperadmins(companyAdminId, `${company} is keeping +${num}`,
      `${company} changed their mind and is keeping +${num}.`);
  }
  const admin = await User.findById(companyAdminId).select("_id isTestAccount").lean();
  const fresh = await NumberRenewal.findById(kept._id).lean();
  if (fresh) await scheduleRecords(companyAdminId, [fresh], admin, await getGraceDays());
  return { ok: true, refunded };
}

module.exports = {
  MAX_CANCEL_ATTEMPTS,
  CANCEL_RETRY_MS,
  estimateEarlyReturnFee,
  cancelOnDidlogic,
  removeNumberFromCompany,
  getCommitmentFee,
  notifySuperadmins,
  processDueRelease,
  attemptCancel,
  releaseUnpaidNumber,
  creditFeeRefund,
  getReleasePreview,
  requestRelease,
  keepNumber,
  fmtDate,
};
