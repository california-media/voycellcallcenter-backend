// Monthly renewal of company phone numbers.
//
// Rules (agreed with the business, Nov 2026):
// - DIDLogic numbers renew on DIDLogic's "Paid until" date; the company is charged
//   12 hours BEFORE it, so we have the money before DIDLogic charges our master account.
//   Numbers that are not on DIDLogic renew on the same day of the month they were
//   bought / added (date we store).
// - After each renewal the NEXT charge is 12h before DIDLogic's NEW "Paid until" (read from
//   DIDLogic after it renews, 1h after the old date; re-checked every 6h until it appears).
// - When superadmin charged activation + first month on assign, the first renewal is at
//   least one month after that charge.
// - Paid by credits → shows in Billing as a credits deduction. Paid by card → Stripe invoice.
// - No polling: each number has ONE one-time EventBridge schedule for the next moment it
//   needs attention (warning, charge, stopped retry, release). It re-books itself.
// - Charge = the Monthly Price shown on My Numbers. Credits first when they cover the
//   full amount, otherwise the full amount goes on the company's saved default card.
// - Warn the company in the app 5 days before.
// - Payment fails → number "stopped": outgoing calls on it are blocked until it is paid
//   (retried once a day while stopped, or "Pay now" on My Numbers).
// - Still unpaid after DIDLogicSettings.renewalGraceDays → DIDLogic numbers are taken off the
//   company ("released") and cancelled on DIDLogic; other numbers stay blocked
//   ("waiting_removal") until the superadmin removes them. null grace days = never automatically.
// - Company pressed Release (releaseRequestedAt) → no warning, no charge; at nextRenewalAt the
//   number is removed / blocked the same way (numberReleaseService).
// - Test accounts (User.isTestAccount) are never charged for renewals.
// - No back-charging: a number starts at its next renewal date after it is first seen.

const NumberRenewal = require("../models/NumberRenewal");
const DIDAssignment = require("../models/DIDAssignment");
const DIDTransaction = require("../models/DIDTransaction");
const DIDLogicSettings = require("../models/DIDLogicSettings");
const Notification = require("../models/Notification");
const User = require("../models/userModel");
const didlogic = require("./didlogicService");
const { getCompanyNumbers, digitsOf } = require("./companyNumbers");

const DAY = 24 * 60 * 60 * 1000;
const WARN_DAYS = 5;
const LOCK_MS = 10 * 60 * 1000;
const DIDLOGIC_LEAD_MS = 12 * 60 * 60 * 1000; // charge 12h before DIDLogic "Paid until"
const DIDLOGIC_FIRST_CHECK_MS = 60 * 60 * 1000;  // look for the new "Paid until" 1h after the old one
const DIDLOGIC_RECHECK_MS = 6 * 60 * 60 * 1000;  // not there yet → look again every 6h
const DIDLOGIC_GIVE_UP_MS = 3 * DAY;             // still not renewed after 3 days → tell superadmin
// Only schedule on AWS (local dev shares the database but must not create schedules
// that point at the production Lambda).
const SCHEDULING_ON = !!process.env.AWS_LAMBDA_FUNCTION_NAME;

// ── Dates ─────────────────────────────────────────────────────────────────────

// Same day-of-month as the anchor, `months` later, at 00:00 UTC.
// Day 29–31 falls back to the last day of shorter months.
function addMonthsKeepDay(anchor, months) {
  const a = new Date(anchor);
  const y = a.getUTCFullYear();
  const m = a.getUTCMonth() + months;
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(a.getUTCDate(), lastDay)));
}

// First renewal date strictly after `after`.
function nextRenewalAfter(anchor, after) {
  const a = new Date(anchor);
  const t = new Date(after);
  let k = Math.max(1, (t.getUTCFullYear() - a.getUTCFullYear()) * 12 + (t.getUTCMonth() - a.getUTCMonth()) - 1);
  let d = addMonthsKeepDay(a, k);
  while (d <= t) d = addMonthsKeepDay(a, ++k);
  return d;
}

const fmtDate = (d) =>
  new Date(d).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric", timeZone: "UTC" });

// When the charge runs for a period ending at `paidUntil`.
const leadOf = (anchorSource) => (anchorSource === "didlogic" ? DIDLOGIC_LEAD_MS : 0);
const chargeTimeFor = (paidUntil, anchorSource) => new Date(new Date(paidUntil).getTime() - leadOf(anchorSource));

// First date on DIDLogic's cycle (same day of month as dlPaidUntil, 0+ months later) on/after minDate.
function firstCycleOnOrAfter(dlPaidUntil, minDate) {
  let d = new Date(dlPaidUntil);
  for (let k = 1; d < minDate && k < 600; k++) d = addMonthsKeepDay(dlPaidUntil, k);
  return d;
}

// Renewal plan for a number with no record yet, or one never renewed.
// No back-charging: the first renewal is always in the future.
function planFor(n, num, paidUntilMap, now) {
  const charged = n.initialChargeAt ? new Date(n.initialChargeAt) : null;
  const dl = paidUntilMap.get(num);
  if (dl && dl > now) {
    // Initial charge covered "first month" → first renewal at least a month after it
    const min = charged ? addMonthsKeepDay(charged, 1) : now;
    const paidUntil = firstCycleOnOrAfter(dl, min);
    return { anchorAt: dl, anchorSource: "didlogic", paidUntil, nextRenewalAt: chargeTimeFor(paidUntil, "didlogic") };
  }
  const anchorAt = n.assignedAt ? new Date(n.assignedAt) : charged || now;
  const paidUntil = nextRenewalAfter(anchorAt, now);
  return { anchorAt, anchorSource: "local", paidUntil, nextRenewalAt: paidUntil };
}

// ── DIDLogic "Paid until" (cached in DIDLogicSettings) ────────────────────────

// Cached map only — no network. Used on page views.
async function getCachedPaidUntilMap() {
  const s = await DIDLogicSettings.findOne({ key: "global" }).select("paidUntilDates").lean();
  return new Map(Object.entries(s?.paidUntilDates || {}).map(([k, v]) => [k, new Date(v)]));
}

// Read "Paid until" from DIDLogic (one quick request) and save it to the cache.
// Falls back to the cache if DIDLogic can't be read.
async function loadPaidUntilMap({ withStatus = false } = {}) {
  try {
    const fresh = await didlogic.getPaidUntilDates();
    await DIDLogicSettings.updateOne(
      { key: "global" },
      { $set: { paidUntilDates: Object.fromEntries(fresh), paidUntilUpdatedAt: new Date() } },
      { upsert: true }
    );
    return withStatus ? { map: fresh, fresh: true } : fresh;
  } catch (err) {
    console.error("[NumberRenewal] DIDLogic paid-until read failed, using cached dates:", err.message);
    const cached = await getCachedPaidUntilMap();
    return withStatus ? { map: cached, fresh: false } : cached;
  }
}

// ── Schedules (one per record, only when something is due) ──────────────────

// When the engine removes / blocks a number the company released: its removal time (= renewal
// time; stopped = at once), but never before the request is LOCK_MS old. A newer request may
// still be charging its fee and finishes by itself; an older one that died is finished here.
function releaseDueAt(rec) {
  const settled = new Date(new Date(rec.releaseRequestedAt).getTime() + LOCK_MS);
  const removeAt = rec.status === "stopped" ? settled : new Date(rec.nextRenewalAt);
  return removeAt > settled ? removeAt : settled;
}

// Next moment this record needs attention, or null for none.
function nextEventAt(rec, admin, graceDays) {
  // Off the company: only a pending DIDLogic cancel retry is left
  if (rec.status === "released") return rec.cancelPending && rec.cancelNextAt ? new Date(rec.cancelNextAt) : null;
  // Blocked until the superadmin removes it: nothing to do
  if (rec.status === "waiting_removal") return null;
  const renewAt = new Date(rec.nextRenewalAt);
  if (rec.status === "active") {
    const warnAt = new Date(renewAt.getTime() - WARN_DAYS * DAY);
    const warned = rec.warnedForRenewalAt && new Date(rec.warnedForRenewalAt).getTime() === renewAt.getTime();
    // Being released: only the removal time, no renewal warning
    let at = rec.releaseRequestedAt ? releaseDueAt(rec)
      : !admin?.isTestAccount && !warned && warnAt > new Date() ? warnAt : renewAt;
    // Waiting for DIDLogic's new "Paid until" after a renewal
    if (rec.awaitingDidlogicAfter && rec.didlogicCheckAt && new Date(rec.didlogicCheckAt) < at) {
      at = new Date(rec.didlogicCheckAt);
    }
    return at;
  }
  // Stopped and released by the company (request in flight, or it died): finish it once settled
  if (rec.releaseRequestedAt) return releaseDueAt(rec);
  // stopped: retry once a day, and release when the grace period ends
  const lastTry = rec.lastAttemptAt || rec.stoppedAt || new Date();
  let at = new Date(new Date(lastTry).getTime() + DAY);
  if (graceDays !== null && rec.stoppedAt) {
    const releaseAt = new Date(new Date(rec.stoppedAt).getTime() + graceDays * DAY);
    if (releaseAt < at) at = releaseAt;
  }
  return at;
}

// Whether a record's one-time schedule must be (re)booked for its next event `at`.
function needsBooking(rec, at, nowMs = Date.now()) {
  if (!rec.scheduledFor) return true;
  const cur = new Date(rec.scheduledFor).getTime();
  // Its time has come: it fired (or is firing) and deleted itself — whatever its run did, book again
  if (cur <= nowMs) return true;
  // Booked before times were rounded up to whole seconds: AWS cut the milliseconds, so it would
  // fire up to 1s before its event and find nothing due
  if (cur % 1000 !== 0) return true;
  // Already booked for this moment (booked times are rounded up to the second), or moved up to
  // "now + 2 min" because the moment was already near
  const want = Math.ceil(at.getTime() / 1000) * 1000;
  return !(cur === want || (at.getTime() < cur && cur - nowMs <= 3 * 60 * 1000));
}

// Make each record's one-time schedule match its next event (AWS calls only on change).
async function scheduleRecords(companyAdminId, records, admin, graceDays) {
  if (!SCHEDULING_ON) return;
  const { setNumberRenewalSchedule, deleteNumberRenewalSchedule } = require("./awsScheduler");
  for (const rec of records) {
    try {
      const at = nextEventAt(rec, admin, graceDays);
      if (!at) {
        if (rec.scheduledFor) {
          await deleteNumberRenewalSchedule(rec._id);
          await NumberRenewal.updateOne({ _id: rec._id }, { $set: { scheduledFor: null } });
        }
        continue;
      }
      if (!needsBooking(rec, at)) continue;
      const when = await setNumberRenewalSchedule({ recordId: rec._id, companyAdminId, at });
      await NumberRenewal.updateOne({ _id: rec._id }, { $set: { scheduledFor: when } });
    } catch (err) {
      console.error(`[NumberRenewal] schedule for ${rec.number} failed:`, err.message);
    }
  }
}

async function unscheduleRecords(records) {
  if (!SCHEDULING_ON) return;
  const { deleteNumberRenewalSchedule } = require("./awsScheduler");
  for (const r of records) {
    if (!r.scheduledFor) continue;
    await deleteNumberRenewalSchedule(r._id).catch((e) =>
      console.error(`[NumberRenewal] delete schedule for ${r.number} failed:`, e.message));
  }
}

// ── Records ───────────────────────────────────────────────────────────────────

// Renewal lock held right now (a charge or a removal is running on this record)
const isLocked = (r) => !!r.processing && !!r.processingAt && Date.now() - new Date(r.processingAt).getTime() < LOCK_MS;

// Make sure every billable number of the company has a renewal record, and drop records
// for numbers the company no longer has. Returns the company's current records.
async function syncCompanyRenewals(companyAdminId, numbers, paidUntilMap, now = new Date(), { freshFromDidlogic = false } = {}) {
  const existing = await NumberRenewal.find({ companyAdminId }).lean();
  const byNum = new Map(existing.map((r) => [r.number, r]));
  // A number being released or waiting for removal keeps its record even when free (it holds that state)
  const inRelease = (r) => r && r.status !== "released" && (r.releaseRequestedAt || r.status === "waiting_removal");
  const wanted = new Map();
  for (const n of numbers) {
    const num = digitsOf(n.number);
    if (Number(n.ourMonthlyPrice) > 0 || inRelease(byNum.get(num))) wanted.set(num, n);
  }

  // Number gone from the company or now free → its renewal record goes too
  // (released ones are kept as history). A locked record (mid-charge / mid-removal) is left to
  // the run holding it.
  const gone = existing.filter((r) => r.status !== "released" && !wanted.has(r.number) && !isLocked(r));
  if (gone.length) {
    const { creditFeeRefund } = require("./numberReleaseService");
    const dropped = [];
    for (const r of gone) {
      // Deleted only if, at the moment of the write, no run holds it (a lock older than LOCK_MS
      // = its run died) and it wasn't released meanwhile: an engine removal racing this must not
      // end with the fee refunded AND the number cancelled on DIDLogic. Else left for a later sync.
      const del = await NumberRenewal.findOneAndDelete({
        _id: r._id,
        status: { $ne: "released" },
        $or: [{ processing: { $ne: true } }, { processingAt: { $lt: new Date(Date.now() - LOCK_MS) } }],
      }).lean();
      if (!del) continue;
      dropped.push(del);
      // Superadmin took a releasing number off the company: nothing goes to DIDLogic, so the
      // early-return fee goes back to the company's credits (once: only one sync deletes it)
      if (del.releaseFeeAmount > 0) await creditFeeRefund(del.companyAdminId, del.number, del.releaseFeeAmount, "removed by the admin");
    }
    await unscheduleRecords(dropped);
  }

  for (const [num, n] of wanted) {
    const r = byNum.get(num);
    if (r && (r.status !== "released" || isLocked(r))) continue;
    // Released moments ago, or its DIDLogic cancel still pending: `numbers` may have been read
    // before that removal finished, so this is no re-buy — never drop the pending cancel
    if (r && (r.cancelPending || (r.releasedAt && now - new Date(r.releasedAt) < LOCK_MS))) continue;
    const plan = planFor(n, num, paidUntilMap, now);
    try {
      await NumberRenewal.findOneAndUpdate(
        // released → re-bought: only reset it if it is still released with no cancel pending
        // (don't clobber a concurrent create or a removal that just finished)
        r ? { _id: r._id, status: "released", cancelPending: { $ne: true } } : { companyAdminId, number: num },
        {
          $set: {
            source: n.source === "pbx" ? "pbx" : "purchased",
            ...plan,
            status: "active",
            stoppedAt: null,
            releasedAt: null,
            lastError: "",
            warnedForRenewalAt: null,
            lastRenewedAt: null,
            lastAttemptAt: null,
            awaitingDidlogicAfter: null,
            didlogicCheckAt: null,
            processing: false,
            releaseRequestedAt: null,
            releaseFeeAmount: 0,
            releaseFeeMethod: "",
            cancelPending: false,
            cancelAttempts: 0,
            cancelNextAt: null,
            cancelLastError: "",
          },
        },
        { upsert: !r }
      );
    } catch (err) {
      if (err.code !== 11000) throw err; // another request created it at the same moment
    }
  }

  // After a renewal: take DIDLogic's NEW "Paid until" as soon as it shows up, and charge
  // 12h before it. Until then paidUntil is only an estimate (old date + 1 month).
  for (const r of existing) {
    if (r.status === "released" || !r.awaitingDidlogicAfter || !wanted.has(r.number)) continue;
    const oldPaid = new Date(r.awaitingDidlogicAfter);
    const dl = paidUntilMap.get(r.number);
    if (dl && dl > oldPaid) {
      const changed = !r.paidUntil || new Date(r.paidUntil).getTime() !== dl.getTime();
      await NumberRenewal.updateOne(
        { _id: r._id, processing: { $ne: true }, awaitingDidlogicAfter: r.awaitingDidlogicAfter },
        {
          $set: {
            anchorAt: dl,
            paidUntil: dl,
            ...(r.status === "active" ? { nextRenewalAt: chargeTimeFor(dl, "didlogic") } : {}),
            awaitingDidlogicAfter: null,
            didlogicCheckAt: null,
            ...(changed ? { warnedForRenewalAt: null } : {}),
          },
        }
      );
      continue;
    }
    // Only judge "not renewed yet" on data just read from DIDLogic (not the page-view cache)
    if (!freshFromDidlogic || !r.didlogicCheckAt || new Date(r.didlogicCheckAt) > now) continue;
    if (now - oldPaid >= DIDLOGIC_GIVE_UP_MS) {
      await NumberRenewal.updateOne(
        { _id: r._id, awaitingDidlogicAfter: r.awaitingDidlogicAfter },
        { $set: { awaitingDidlogicAfter: null, didlogicCheckAt: null } }
      );
      const superadmins = await User.find({ role: "superadmin" }).select("_id").lean();
      await notify(superadmins.map((s) => s._id), companyAdminId, `DIDLogic did not renew +${r.number}`,
        `+${r.number} was paid until ${fmtDate(oldPaid)} on DIDLogic and still shows no new "Paid until" 3 days later. ` +
        `The company has paid us; check the DIDLogic balance / number status. Next charge uses an estimated date (${fmtDate(r.paidUntil)}).`);
    } else {
      await NumberRenewal.updateOne(
        { _id: r._id, awaitingDidlogicAfter: r.awaitingDidlogicAfter },
        { $set: { didlogicCheckAt: new Date(now.getTime() + DIDLOGIC_RECHECK_MS) } }
      );
    }
  }

  // Until a number's first renewal, keep its date in line with DIDLogic: a number bought in
  // the app may show up on DIDLogic later, or DIDLogic's "Paid until" may differ from our guess.
  // Only while not yet due, so a renewal that is already due is never skipped.
  for (const r of existing) {
    if (r.status !== "active" || r.lastRenewedAt || !wanted.has(r.number)) continue;
    if (new Date(r.nextRenewalAt) <= now) continue;
    const plan = planFor(wanted.get(r.number), r.number, paidUntilMap, now);
    // A number being released stays a DIDLogic number if it drops off DIDLogic's list
    // (it is still cancelled there at removal time, never blocked)
    if (r.releaseRequestedAt && r.anchorSource === "didlogic" && plan.anchorSource !== "didlogic") continue;
    const same = r.anchorSource === plan.anchorSource && r.paidUntil &&
      new Date(r.paidUntil).getTime() === plan.paidUntil.getTime();
    if (same) continue;
    await NumberRenewal.updateOne(
      { _id: r._id, processing: { $ne: true }, lastRenewedAt: null },
      { $set: { ...plan, warnedForRenewalAt: null } }
    );
  }

  return NumberRenewal.find({ companyAdminId }).lean();
}

// ── Helpers ───────────────────────────────────────────────────────────────────

async function notify(userIds, companyId, title, description) {
  const ids = (Array.isArray(userIds) ? userIds : [userIds]).filter(Boolean);
  if (!ids.length) return;
  await Notification.insertMany(
    ids.map((userId) => ({ userId, companyId, title, description, body: "", attachments: [], category: "billing" }))
  );
}

// Credits first when they cover the full amount (shown as a credits deduction),
// else the full amount on the saved card (Stripe invoice "Number Renewal").
async function chargeCompany(companyAdminId, amount, description) {
  const { chargeCreditsOrCard } = require("../controllers/creditsController");
  return chargeCreditsOrCard(companyAdminId, amount, description, { label: "NUMBER_RENEWAL", invoiceType: "Number Renewal" });
}

async function getGraceDays() {
  const s = await DIDLogicSettings.findOne({ key: "global" }).select("renewalGraceDays").lean();
  const g = s?.renewalGraceDays;
  return g === null || g === undefined || g === "" ? null : Number(g);
}

// ── Renew one number ──────────────────────────────────────────────────────────

// Charges one due (active) or stopped renewal. Locked so the daily job and "Pay now"
// can never charge the same period twice.
async function processRenewal(rec, numberInfo, admin, now = new Date()) {
  const locked = await NumberRenewal.findOneAndUpdate(
    {
      _id: rec._id,
      $or: [{ processing: { $ne: true } }, { processingAt: { $lt: new Date(now.getTime() - LOCK_MS) } }],
    },
    { $set: { processing: true, processingAt: new Date() } },
    { new: true }
  ).lean();
  if (!locked) return { ok: false, reason: "busy" };

  try {
    // Being released: never charged a renewal
    if (locked.releaseRequestedAt) return { ok: false, reason: "not_due" };
    const due = locked.status === "stopped" || (locked.status === "active" && new Date(locked.nextRenewalAt) <= now);
    if (!due) return { ok: false, reason: "not_due" };

    const companyAdminId = admin._id;
    const num = locked.number;
    const src = locked.anchorSource;
    // Period being paid: paidUntil → next date on the same monthly cycle
    const dueAt = locked.paidUntil
      ? new Date(locked.paidUntil)
      : new Date(new Date(locked.nextRenewalAt).getTime() + leadOf(src));
    const nextPaidUntil = nextRenewalAfter(locked.anchorAt, dueAt);
    const nextAt = chargeTimeFor(nextPaidUntil, src);
    const price = Number(Number(numberInfo?.ourMonthlyPrice || 0).toFixed(2));
    const period = `${fmtDate(dueAt)} – ${fmtDate(nextPaidUntil)}`;
    const didAssignmentId = numberInfo?.source === "purchased" ? numberInfo._id : null;
    const wasStopped = locked.status === "stopped";

    const markRenewed = (amount, method) =>
      NumberRenewal.updateOne(
        { _id: locked._id },
        {
          $set: {
            status: "active", stoppedAt: null, lastError: "",
            lastRenewedAt: now, lastChargeAmount: amount, lastChargeMethod: method,
            lastAttemptAt: now,
            paidUntil: nextPaidUntil, // estimate for DIDLogic numbers until their new date is read
            nextRenewalAt: nextAt,
            ...(src === "didlogic"
              ? { awaitingDidlogicAfter: dueAt, didlogicCheckAt: new Date(dueAt.getTime() + DIDLOGIC_FIRST_CHECK_MS) }
              : {}),
          },
        }
      );

    if (admin.isTestAccount || price <= 0) {
      const method = admin.isTestAccount ? "test_account" : "free";
      await markRenewed(0, method);
      if (admin.isTestAccount) {
        await DIDTransaction.create({
          userId: companyAdminId, type: "monthly_renewal", amount: 0, number: num, didAssignmentId,
          countryName: numberInfo?.countryName || "",
          description: `Monthly renewal: +${num} (${period}) — test account, not charged`,
          status: "completed",
        });
      }
      return { ok: true, method, amount: 0 };
    }

    const description = `Monthly renewal: +${num} (${period})`;
    const pay = await chargeCompany(companyAdminId, price, description);

    if (pay.paid) {
      await markRenewed(price, pay.method);
      await DIDTransaction.create({
        userId: companyAdminId, type: "monthly_renewal", amount: price, number: num, didAssignmentId,
        countryName: numberInfo?.countryName || "",
        description: `${description} — paid by ${pay.method === "card" ? "card" : "credits"}`,
        status: "completed",
        invoiceId: pay.invoiceId || null,
      });
      const paidBy = pay.method === "card" ? "card" : "credits";
      if (wasStopped) {
        await notify(companyAdminId, companyAdminId, `Number +${num} renewed and working again`,
          `Renewal of $${price.toFixed(2)} was paid by ${paidBy}. Calls from +${num} are allowed again. Next renewal: ${fmtDate(nextAt)}.`);
      } else {
        await notify(companyAdminId, companyAdminId, `Number +${num} renewed`,
          `+${num} was renewed for $${price.toFixed(2)}, paid by ${paidBy}. Next renewal: ${fmtDate(nextAt)}.`);
      }
      return { ok: true, method: pay.method, amount: price };
    }

    // Payment failed
    if (!wasStopped) {
      await NumberRenewal.updateOne(
        { _id: locked._id },
        { $set: { status: "stopped", stoppedAt: now, lastAttemptAt: now, lastError: pay.reason } }
      );
      await DIDTransaction.create({
        userId: companyAdminId, type: "monthly_renewal", amount: price, number: num, didAssignmentId,
        countryName: numberInfo?.countryName || "",
        description: `${description} — payment failed: ${pay.reason}`,
        status: "failed",
      });
      const grace = await getGraceDays();
      const graceText = grace !== null
        ? ` If it is not paid within ${grace} day${grace === 1 ? "" : "s"}, the number will be removed from your account.`
        : "";
      await notify(companyAdminId, companyAdminId, `Number +${num} stopped — renewal not paid`,
        `We couldn't take the $${price.toFixed(2)} monthly renewal: not enough credits and the card payment failed (${pay.reason}). ` +
        `Calls from +${num} are blocked until it is paid. Add credits or update your card, then press "Pay now" on My Numbers.${graceText}`);
    } else {
      await NumberRenewal.updateOne({ _id: locked._id }, { $set: { lastError: pay.reason, lastAttemptAt: now } });
    }
    return { ok: false, reason: pay.reason, amount: price };
  } finally {
    await NumberRenewal.updateOne({ _id: rec._id }, { $set: { processing: false } });
  }
}

// ── One company ───────────────────────────────────────────────────────────────

async function runForCompany(companyAdminId, paidUntilMap, graceDays, now = new Date(), opts = {}) {
  const { processDueRelease, attemptCancel, releaseUnpaidNumber } = require("./numberReleaseService");
  // Numbers already off the company: retry their DIDLogic cancel when due. First, so it also
  // happens for a company that is gone (admin deleted) — it needs no admin or number info.
  const offCompany = await NumberRenewal.find({ companyAdminId, status: "released", cancelPending: true }).lean();
  for (const rec of offCompany) {
    if (rec.cancelNextAt && new Date(rec.cancelNextAt) <= now) await attemptCancel(rec, now);
  }

  const admin = await User.findById(companyAdminId).select("_id role isTestAccount").lean();
  if (!admin || admin.role !== "companyAdmin") {
    // Book their next cancel tries (nothing else is done for such a company)
    if (offCompany.length) {
      const after = await NumberRenewal.find({ _id: { $in: offCompany.map((r) => r._id) } }).lean();
      await scheduleRecords(companyAdminId, after, admin, graceDays);
    }
    return { skipped: true };
  }

  const numbers = await getCompanyNumbers(companyAdminId);
  const infoByNum = new Map(numbers.map((n) => [digitsOf(n.number), n]));
  const records = await syncCompanyRenewals(companyAdminId, numbers, paidUntilMap, now, opts);
  const result = { warned: 0, renewed: 0, stopped: 0, released: 0 };

  for (const rec of records) {
    // Already off the company: its DIDLogic cancel retry was handled above
    if (rec.status === "released") continue;
    // Blocked until the superadmin removes it by hand: no charges, no messages
    if (rec.status === "waiting_removal") continue;
    const info = infoByNum.get(rec.number);
    if (!info) continue;
    const nextAt = new Date(rec.nextRenewalAt);

    // Being released (active, or stopped and released at once): no warning, no charge, no grace
    // removal; take it off / block it at releaseDueAt (also finishes a request that died).
    if (rec.releaseRequestedAt) {
      if (releaseDueAt(rec) <= now && await processDueRelease(rec, paidUntilMap, now)) result.released++;
      continue;
    }

    // 5-day warning (in app only). Test accounts are never charged, so no warning.
    if (rec.status === "active" && !admin.isTestAccount && nextAt > now && nextAt - now <= WARN_DAYS * DAY &&
        (!rec.warnedForRenewalAt || new Date(rec.warnedForRenewalAt).getTime() !== nextAt.getTime())) {
      const days = Math.max(1, Math.ceil((nextAt - now) / DAY));
      const price = Number(info.ourMonthlyPrice) || 0;
      await notify(companyAdminId, companyAdminId, `Number +${rec.number} renews in ${days} day${days === 1 ? "" : "s"}`,
        `+${rec.number} renews on ${fmtDate(nextAt)} for $${price.toFixed(2)}.`);
      await NumberRenewal.updateOne({ _id: rec._id }, { $set: { warnedForRenewalAt: nextAt } });
      result.warned++;
    }

    // Due, or stopped and a day has passed since the last try
    const lastTry = rec.lastAttemptAt || rec.stoppedAt;
    const retryDue = rec.status === "stopped" && (!lastTry || now - new Date(lastTry) >= DAY - 5 * 60 * 1000);
    if ((rec.status === "active" && nextAt <= now) || retryDue) {
      const r = await processRenewal(rec, info, admin, now);
      if (r.ok) result.renewed++;
      else if (r.reason !== "busy" && r.reason !== "not_due") result.stopped++;
    }

    // Still stopped after the grace period → DIDLogic number removed + cancelled, others blocked
    if (graceDays !== null) {
      const fresh = await NumberRenewal.findById(rec._id).lean();
      if (fresh?.status === "stopped" && fresh.stoppedAt && now - new Date(fresh.stoppedAt) >= graceDays * DAY &&
          await releaseUnpaidNumber(fresh, companyAdminId, paidUntilMap, now)) {
        result.released++;
      }
    }
  }

  // Book the next moment each number needs attention
  const after = await NumberRenewal.find({ companyAdminId }).lean();
  await scheduleRecords(companyAdminId, after, admin, graceDays);
  return result;
}

// One company — what a number's one-time schedule runs.
async function runCompanyRenewals(companyAdminId, { now = new Date() } = {}) {
  const { map: paidUntilMap, fresh } = await loadPaidUntilMap({ withStatus: true });
  const graceDays = await getGraceDays();
  return runForCompany(companyAdminId, paidUntilMap, graceDays, now, { freshFromDidlogic: fresh });
}

// ── All companies (run by hand once after deploy: POST /cron/number-renewals) ──

async function runNumberRenewalJob({ now = new Date() } = {}) {
  const { map: paidUntilMap, fresh } = await loadPaidUntilMap({ withStatus: true });
  const graceDays = await getGraceDays();

  // Every company that has (or had) a billable number
  const ids = new Set();
  (await DIDAssignment.distinct("companyAdminId", { status: "assigned" })).forEach((id) => id && ids.add(String(id)));
  const extOwners = await User.find({ "assignedExtensions.monthlyPrice": { $gt: 0 } })
    .select("_id role createdByWhichCompanyAdmin").lean();
  for (const u of extOwners) ids.add(String(u.role === "user" ? u.createdByWhichCompanyAdmin : u._id));
  (await NumberRenewal.distinct("companyAdminId", { status: { $ne: "released" } })).forEach((id) => ids.add(String(id)));
  // Numbers already off the company whose DIDLogic cancel is still being retried
  (await NumberRenewal.distinct("companyAdminId", { cancelPending: true })).forEach((id) => ids.add(String(id)));

  const summary = { companies: 0, warned: 0, renewed: 0, stopped: 0, released: 0, errors: [] };
  for (const id of ids) {
    if (!id || id === "null" || id === "undefined") continue;
    try {
      const r = await runForCompany(id, paidUntilMap, graceDays, now, { freshFromDidlogic: fresh });
      if (r.skipped) continue;
      summary.companies++;
      summary.warned += r.warned;
      summary.renewed += r.renewed;
      summary.stopped += r.stopped;
      summary.released += r.released;
    } catch (err) {
      console.error(`[NumberRenewal] company ${id} failed:`, err.message);
      summary.errors.push({ companyAdminId: id, error: err.message });
    }
  }
  console.log("[NumberRenewal] done:", JSON.stringify(summary));
  return summary;
}

// ── Used by API endpoints ─────────────────────────────────────────────────────

// For My Numbers: make sure records exist (cached DIDLogic dates only — no slow network
// call on page view) and return Map(digits → record).
async function getRenewalsForCompany(companyAdminId, numbers) {
  const paidUntilMap = await getCachedPaidUntilMap();
  const records = await syncCompanyRenewals(companyAdminId, numbers, paidUntilMap);
  const admin = await User.findById(companyAdminId).select("_id isTestAccount").lean();
  await scheduleRecords(companyAdminId, records, admin, await getGraceDays());
  return new Map(records.map((r) => [r.number, r]));
}

// After a number is added to / removed from a company: create or drop its renewal record
// and book its schedule. Reads DIDLogic "Paid until" fresh. Never throws.
async function refreshCompanyRenewals(companyAdminId) {
  try {
    const paidUntilMap = await loadPaidUntilMap();
    const numbers = await getCompanyNumbers(companyAdminId);
    const records = await syncCompanyRenewals(companyAdminId, numbers, paidUntilMap);
    const admin = await User.findById(companyAdminId).select("_id isTestAccount").lean();
    await scheduleRecords(companyAdminId, records, admin, await getGraceDays());
  } catch (err) {
    console.error(`[NumberRenewal] refresh for company ${companyAdminId} failed:`, err.message);
  }
}

// "Pay now" on a stopped number (or a number that is due).
async function renewNow(companyAdminId, number) {
  const num = digitsOf(number);
  const rec = await NumberRenewal.findOne({ companyAdminId, number: num }).lean();
  if (!rec || rec.status === "released") return { ok: false, status: 404, message: "Number not found in your account." };
  if (rec.status === "waiting_removal") return { ok: false, status: 400, message: "This number is waiting to be removed by the admin." };
  const admin = await User.findById(companyAdminId).select("_id role isTestAccount").lean();
  const numbers = await getCompanyNumbers(companyAdminId);
  const info = numbers.find((n) => digitsOf(n.number) === num);
  if (!info) return { ok: false, status: 404, message: "Number not found in your account." };
  const r = await processRenewal(rec, info, admin);
  const fresh = await NumberRenewal.find({ companyAdminId }).lean();
  await scheduleRecords(companyAdminId, fresh, admin, await getGraceDays());
  if (r.ok) return { ok: true, method: r.method, amount: r.amount };
  if (r.reason === "not_due") return { ok: false, status: 400, message: "This number has nothing to pay right now." };
  if (r.reason === "busy") return { ok: false, status: 409, message: "A payment for this number is already in progress. Try again in a minute." };
  return { ok: false, status: 402, message: `Payment failed: ${r.reason}. Add credits or update your card and try again.` };
}

// Why calls from this number are blocked: "stopped" (renewal unpaid) or "waiting_removal"
// (waiting for the superadmin to remove it); null = not blocked.
async function blockedNumberStatus(companyAdminId, number) {
  const num = digitsOf(number);
  if (!num) return null;
  const rec = await NumberRenewal.findOne({ companyAdminId, number: num, status: { $in: ["stopped", "waiting_removal"] } })
    .select("status").lean();
  return rec?.status || null;
}

// True when calls from this number must be blocked (renewal unpaid, or waiting for the
// superadmin to remove it).
async function isNumberStopped(companyAdminId, number) {
  return !!(await blockedNumberStatus(companyAdminId, number));
}

module.exports = {
  runNumberRenewalJob,
  runCompanyRenewals,
  refreshCompanyRenewals,
  getRenewalsForCompany,
  renewNow,
  isNumberStopped,
  blockedNumberStatus,
  loadPaidUntilMap,
  nextEventAt,
  // exported for tests / scripts
  addMonthsKeepDay,
  nextRenewalAfter,
  planFor,
  syncCompanyRenewals,
  processRenewal,
  runForCompany,
  notify,
  needsBooking,
  // used by numberReleaseService
  scheduleRecords,
  chargeTimeFor,
  getGraceDays,
  LOCK_MS,
};
