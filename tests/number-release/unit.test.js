const S = require("./_setup");
const { connect, check, done, stubs, makeCompany, makeSuperadmin, makePurchasedNumber, mongoose } = S;
const User = require("../../models/userModel");
const DIDAssignment = require("../../models/DIDAssignment");
const Notification = require("../../models/Notification");
const DIDTransaction = require("../../models/DIDTransaction");
const NumberRenewal = require("../../models/NumberRenewal");
const rel = require("../../services/numberReleaseService");
const { estimateEarlyReturnFee, cancelOnDidlogic, getCommitmentFee, removeNumberFromCompany, notifySuperadmins } = rel;
const d = (s) => new Date(s + "T00:00:00Z");

(async () => {
  await connect("nr_unit");
  const NUM = "48000000001";

  console.log("model");
  const paths = NumberRenewal.schema.paths;
  check("status enum has waiting_removal", paths.status.enumValues.includes("waiting_removal"));
  check("release fields exist", ["releaseRequestedAt", "releaseFeeAmount", "releaseFeeMethod", "cancelPending", "cancelAttempts", "cancelNextAt", "cancelLastError"].every((p) => paths[p]));
  check("DIDTransaction types", DIDTransaction.schema.paths.type.enumValues.includes("early_return_fee") && DIDTransaction.schema.paths.type.enumValues.includes("early_return_refund"));
  check("constants", rel.MAX_CANCEL_ATTEMPTS === 5 && rel.CANCEL_RETRY_MS === 3600000);

  console.log("estimateEarlyReturnFee");
  check("no commitment → null", estimateEarlyReturnFee({ commitmentMonths: null, commitmentStart: d("2026-01-10"), removeAt: d("2026-11-10"), monthlyPrice: 4 }) === null);
  check("commitment over → null", estimateEarlyReturnFee({ commitmentMonths: 6, commitmentStart: d("2026-01-10"), removeAt: d("2026-11-10"), monthlyPrice: 4 }) === null);
  const f = estimateEarlyReturnFee({ commitmentMonths: 12, commitmentStart: d("2026-01-10"), removeAt: d("2026-11-10"), monthlyPrice: 4 });
  check("2 months left → $8", f.months === 2 && f.amount === 8 && f.commitmentEndsAt.toISOString().startsWith("2027-01-10"));
  const g = estimateEarlyReturnFee({ commitmentMonths: 12, commitmentStart: d("2026-01-10"), removeAt: d("2026-11-25"), monthlyPrice: 4 });
  check("started month counts as full", g.months === 2 && g.amount === 8);
  check("price 0 → null", estimateEarlyReturnFee({ commitmentMonths: 12, commitmentStart: d("2026-01-10"), removeAt: d("2026-11-10"), monthlyPrice: 0 }) === null);
  const r = estimateEarlyReturnFee({ commitmentMonths: 12, commitmentStart: d("2026-01-10"), removeAt: d("2026-11-10"), monthlyPrice: 3.333 });
  check("amount rounded to cents", r.amount === 6.67);

  console.log("cancelOnDidlogic");
  const dry = await cancelOnDidlogic(NUM);
  check("local = dry run", dry.code === "dry_run" && dry.ok && stubs.releaseCalls.length === 0);
  process.env.AWS_LAMBDA_FUNCTION_NAME = "test";
  stubs.releaseResult = { dids: [{ number: NUM }] };
  let x = await cancelOnDidlogic(NUM);
  check("cancelled", x.ok && x.code === "cancelled");
  check("API called with digits", stubs.releaseCalls[0][0] === NUM);
  stubs.releaseResult = { dids: [], warnings: [{ code: "not_in_inventory", number: NUM }] };
  x = await cancelOnDidlogic(NUM);
  check("warning not_in_inventory ok", x.ok && x.code === "not_in_inventory");
  stubs.releaseResult = { dids: [], warnings: [{ code: "insufficient_funds", number: NUM }] };
  x = await cancelOnDidlogic(NUM);
  check("insufficient_funds not ok", !x.ok && x.code === "insufficient_funds");
  stubs.releaseResult = { dids: [], warnings: [{ code: "cancellation_failed", number: "999" }] };
  x = await cancelOnDidlogic(NUM);
  check("other number's warning ignored → error", !x.ok && x.code === "error");
  stubs.releaseResult = Object.assign(new Error("422"), { response: { status: 422 } });
  x = await cancelOnDidlogic(NUM);
  check("422 → not_in_inventory ok", x.ok && x.code === "not_in_inventory");
  stubs.releaseResult = new Error("ECONNRESET");
  x = await cancelOnDidlogic(NUM);
  check("thrown → error", !x.ok && x.code === "error" && /ECONNRESET/.test(x.message));
  delete process.env.AWS_LAMBDA_FUNCTION_NAME;

  console.log("getCommitmentFee");
  stubs.masterDids = [{ number: NUM, commitment_months: 12 }];
  check("commitment fee from master DIDs", (await getCommitmentFee({ assignedAt: d("2026-01-10"), ourMonthlyPrice: 4 }, NUM, d("2026-11-10"))).amount === 8);
  check("falls back to initialChargeAt", (await getCommitmentFee({ initialChargeAt: d("2026-01-10"), ourMonthlyPrice: 4 }, NUM, d("2026-11-10"))).amount === 8);
  stubs.masterDids = [{ number: NUM, commitment_months: null }];
  check("no commitment → null", (await getCommitmentFee({ assignedAt: d("2026-01-10"), ourMonthlyPrice: 4 }, NUM, d("2026-11-10"))) === null);
  // Term counts from the earliest date we know for the number, never a later company assignment
  stubs.masterDids = [{ number: NUM, commitment_months: 12 }];
  check("earliest of assignedAt / initialChargeAt",
    (await getCommitmentFee({ assignedAt: d("2026-10-01"), initialChargeAt: d("2026-01-10"), ourMonthlyPrice: 4 }, NUM, d("2026-11-10"))).months === 2);
  const POOL = "48000000002";
  stubs.masterDids = [{ number: POOL, commitment_months: 12 }];
  const pool = await makeCompany();
  const poolDid = await makePurchasedNumber(pool.admin, POOL, { assignedAt: d("2026-10-01") });
  await DIDAssignment.collection.updateOne({ _id: poolDid._id }, { $set: { createdAt: d("2026-01-10") } }); // in our pool since January
  const poolFee = await getCommitmentFee({ ...poolDid.toObject(), assignedAt: d("2026-10-01") }, POOL, d("2026-11-10"));
  check("pool number: term from DIDAssignment.createdAt, not assignedAt → 2 months, not 11",
    poolFee.months === 2 && poolFee.amount === 8 && poolFee.commitmentEndsAt.toISOString().startsWith("2027-01-10"));

  console.log("removeNumberFromCompany");
  const { admin, agent } = await makeCompany({ withAgent: true });
  const a = await makePurchasedNumber(admin, NUM, { agentId: agent._id });
  await User.updateOne({ _id: agent._id }, { $set: { defaultCallerDID: "+48 000 000 001", defaultCallerNumber: NUM, assignedCallerNumbers: [NUM, "111"] } });
  await User.updateOne({ _id: admin._id }, { $set: { defaultCallerDID: "999" } });
  await removeNumberFromCompany(admin._id, NUM);
  const ag = await User.findById(agent._id);
  check("DIDAssignment released", (await DIDAssignment.findById(a._id)).status === "released");
  check("agent defaultCallerDID cleared", ag.defaultCallerDID === null);
  check("agent defaultCallerNumber cleared", ag.defaultCallerNumber === null);
  check("caller number pulled", !ag.assignedCallerNumbers.includes(NUM) && ag.assignedCallerNumbers.includes("111"));
  check("other default untouched", (await User.findById(admin._id)).defaultCallerDID === "999");

  console.log("notifySuperadmins");
  const sa = await makeSuperadmin();
  await notifySuperadmins(admin._id, "T", "Hello\nworld");
  check("bell row per superadmin", (await Notification.countDocuments({ userId: sa._id, title: "T" })) === 1);
  check("one email to superadmins", stubs.emails.length === 1 && stubs.emails[0].to.includes(sa.email));
  const orig = require("../../utils/emailUtils").sendAdminBroadcastEmail;
  require("../../utils/emailUtils").sendAdminBroadcastEmail = async () => { throw new Error("smtp down"); };
  let threw = false;
  try { await notifySuperadmins(admin._id, "T2", "x"); } catch { threw = true; }
  require("../../utils/emailUtils").sendAdminBroadcastEmail = orig;
  check("email failure does not throw", !threw);
  check("bell still created on email failure", (await Notification.countDocuments({ userId: sa._id, title: "T2" })) === 1);
  await User.updateOne({ _id: sa._id }, { $unset: { email: "" } }); // no superadmin has an email
  const emailsBefore = stubs.emails.length;
  await notifySuperadmins(admin._id, "T3", "x");
  check("no superadmin email → no email sent, bell still created",
    stubs.emails.length === emailsBefore && (await Notification.countDocuments({ userId: sa._id, title: "T3" })) === 1);

  console.log("schedule times");
  const { numberRenewalScheduleTime } = require("../../services/awsScheduler");
  const { needsBooking } = require("../../services/numberRenewalService");
  const NOWMS = Date.parse("2026-11-20T10:00:00.000Z");
  const at = new Date("2026-11-20T11:00:00.400Z"); // e.g. cancelNextAt = now + 1h, with milliseconds
  const booked = numberRenewalScheduleTime(at, NOWMS);
  check("booking rounds UP to the next whole second (never fires before the event)",
    booked.toISOString() === "2026-11-20T11:00:01.000Z" && booked >= at);
  check("a whole-second time is kept", numberRenewalScheduleTime(d("2026-12-01"), NOWMS).getTime() === d("2026-12-01").getTime());
  const soon = numberRenewalScheduleTime(new Date(NOWMS - 5000), NOWMS + 300);
  check("past / near time → now + 2 min, rounded up", soon.getTime() === NOWMS + 121000);
  check("not booked → book", needsBooking({ scheduledFor: null }, at, NOWMS));
  check("booked for this event → leave", !needsBooking({ scheduledFor: booked }, at, NOWMS));
  check("booking in the past (fired early, nothing done) → book again",
    needsBooking({ scheduledFor: new Date(NOWMS - 400) }, new Date(NOWMS - 400), NOWMS));
  check("booking in the past, event moved up to it → book again",
    needsBooking({ scheduledFor: new Date(NOWMS - 60000) }, new Date(NOWMS - 120000), NOWMS));
  check("old booking with milliseconds (AWS cuts them) → book again",
    needsBooking({ scheduledFor: at }, at, NOWMS));
  check("moved up to now + 2 min for a past event → leave",
    !needsBooking({ scheduledFor: new Date(NOWMS + 120000) }, new Date(NOWMS - 1000), NOWMS));
  check("event moved earlier → book again", needsBooking({ scheduledFor: booked }, new Date(NOWMS + 30 * 60000), NOWMS));
  check("event moved later → book again", needsBooking({ scheduledFor: booked }, new Date(at.getTime() + 3600000), NOWMS));

  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  done();
})().catch((e) => { console.error(e); process.exit(1); });
