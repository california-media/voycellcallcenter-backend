// Per-extension "Charge for calls" + reassign price fix. Run: node tests/call-charges/charges.test.js
const S = require("../number-release/_setup");
const { connect, check, done, stubs, makeCompany, makeSuperadmin, mongoose } = S;
process.env.AWS_LAMBDA_FUNCTION_NAME = "test"; // skip local-only debug file writes
const User = require("../../models/userModel");
const DIDAssignment = require("../../models/DIDAssignment");
const LiveCallBilling = require("../../models/LiveCallBilling");
const CallRate = require("../../models/CallRate");
const billing = require("../../controllers/liveBillingController");
const sa = require("../../controllers/admin/superAdminController");
const adminUser = require("../../controllers/admin/adminUserController");
const { _calculateAndBill } = require("../../controllers/getYeasterCallHistoryController");
// Renewal schedules for priced numbers go to AWS: stub them (looked up at call time)
const scheduler = require("../../services/awsScheduler");
scheduler.setNumberRenewalSchedule = async ({ at }) => at;
scheduler.deleteNumberRenewalSchedule = async () => {};

const oid = () => new mongoose.Types.ObjectId();
const http = async (handler, req) => {
  const out = { code: 200, body: null };
  const res = { status(c) { out.code = c; return this; }, json(b) { out.body = b; return this; } };
  await handler({ params: {}, body: {}, query: {}, ...req }, res);
  return out;
};
const FREE = "971500000001", PAID = "971500000004", DEST = "+971509999999";
const balanceOf = async (u) => (await User.findById(u._id).lean()).creditBalance;
const setBalance = (u, v) => User.updateOne({ _id: u._id }, { $set: { creditBalance: v } });
const entryOf = async (u, tel) => ((await User.findById(u._id).lean()).assignedExtensions || []).find((e) => e.PBX_TELEPHONE === tel);
const pre = (u, num) => http(billing.preCallCheck, { user: { _id: u._id }, body: { destination: DEST, selectedDIDNumber: num } });
const minute = (u, num, id) => http(billing.deductLiveMinute, { user: { _id: u._id }, body: { destination: DEST, sdkCallId: id, selectedDIDNumber: num } });

(async () => {
  await connect("call_charges");
  const A = oid();
  const superadmin = await makeSuperadmin();
  await User.updateOne({ _id: superadmin._id }, { $set: { PBXDevices: [{ deviceId: A, deviceName: "Device A", isActive: true }] } });
  await CallRate.create({ country: "UAE", prefix: "971", standardRate: 0.1 });
  const X = await makeCompany({ withAgent: true });
  const admin = X.admin, agent = X.agent;
  await User.updateOne({ _id: admin._id }, { $set: { assignedExtensions: [
    { extensionNumber: "1003", PBX_TELEPHONE: FREE, assignedDeviceId: String(A), chargeCalls: false, perMinuteRate: 0.2, monthlyPrice: 7 },
    { extensionNumber: "1004", PBX_TELEPHONE: PAID, assignedDeviceId: String(A) },
  ] } });
  stubs.reset();
  let r;

  // ── schema default ──
  check("existing entry without the field counts as charged", (await entryOf(admin, PAID)).chargeCalls !== false);

  // ── pre-call check ──
  await setBalance(admin, 0);
  r = await pre(agent, FREE);
  check("free number: can call at $0, billing off", r.body.canCall === true && r.body.billing === false && r.body.free === true);
  r = await pre(agent, PAID);
  check("charged number at $0: blocked as before", r.body.canCall === false && r.body.billing === true);
  r = await pre(agent, "+971 50 000 0001");
  check("free number matched in any format", r.body.free === true);

  // ── per-minute charge ──
  await setBalance(admin, 5);
  r = await minute(agent, FREE, "call-free");
  check("free number: no deduction, reason free", r.body.success === false && r.body.reason === "free" && await balanceOf(admin) === 5);
  const freeRow = await LiveCallBilling.findOne({ sdkCallId: "call-free" }).lean();
  check("free number: call remembered as free, nothing billed", freeRow?.free === true && freeRow.billedMinutes === 0 && freeRow.totalCharged === 0);
  r = await minute(agent, PAID, "call-paid");
  check("charged number: deducted as before", r.body.success === true && Math.abs(await balanceOf(admin) - 4.9) < 1e-9);

  // ── who decides: admin's entry, else agent's ──
  await User.updateOne({ _id: agent._id }, { $set: { assignedExtensions: [
    { extensionNumber: "1003", PBX_TELEPHONE: FREE, assignedDeviceId: String(A), chargeCalls: true }] } });
  check("admin entry decides over a stale agent copy", (await pre(agent, FREE)).body.free === true);
  check("helper: charged number", await billing.chargesCallsFrom(admin._id, PAID) === true);
  // single-channel ext moved to the agent: admin has no entry, the agent's entry decides
  await User.updateOne({ _id: admin._id }, { $pull: { assignedExtensions: { PBX_TELEPHONE: FREE } } });
  await User.updateOne({ _id: agent._id }, { $set: { "assignedExtensions.0.chargeCalls": false } });
  check("no admin entry: agent's entry decides", await billing.chargesCallsFrom(admin._id, FREE) === false);
  await User.updateOne({ _id: admin._id }, { $push: { assignedExtensions:
    { extensionNumber: "1003", PBX_TELEPHONE: FREE, assignedDeviceId: String(A), chargeCalls: false, perMinuteRate: 0.2, monthlyPrice: 7 } } });
  await User.updateOne({ _id: agent._id }, { $set: { assignedExtensions: [] } });

  // ── purchased DID linked to a free extension (auto-resolve path, no number picked) ──
  await DIDAssignment.create({ number: FREE, companyAdminId: admin._id, assignedAgentId: agent._id, status: "assigned" });
  r = await http(billing.preCallCheck, { user: { _id: agent._id }, body: { destination: DEST } });
  check("auto-resolved DID on a free extension: free", r.body.free === true);
  // a different company number stays charged (option A)
  const other = await makeCompany({ withAgent: true, companyName: "Other Co" });
  await DIDAssignment.create({ number: "971500000777", companyAdminId: other.admin._id, status: "assigned" });
  await setBalance(other.admin, 0);
  check("unrelated purchased number: still charged", (await pre(other.agent, "971500000777")).body.canCall === false);

  // ── after-call (CDR) fallback ──
  await DIDAssignment.create({ number: PAID, companyAdminId: admin._id, status: "assigned" });
  await setBalance(admin, 5);
  r = await _calculateAndBill({ companyAdminId: admin._id, userId: agent._id, call_from: FREE, call_to: DEST, talk_time: 125, yeastarId: "cdr-free" });
  check("CDR: free number not charged", r === null && await balanceOf(admin) === 5);
  r = await _calculateAndBill({ companyAdminId: admin._id, userId: agent._id, call_from: PAID, call_to: DEST, talk_time: 125, yeastarId: "cdr-paid" });
  check("CDR: charged number billed as before (3 min)", r && Math.abs(r.charges - 0.3) < 1e-9 && Math.abs(await balanceOf(admin) - 4.7) < 1e-9);

  // ── superadmin save ──
  const list = async () => (await User.findById(admin._id).lean()).assignedExtensions.map((e) => ({ ...e }));
  await User.updateOne({ _id: agent._id }, { $set: { assignedExtensions: [
    { extensionNumber: "1004", PBX_TELEPHONE: PAID, assignedDeviceId: String(A), channels: 2 }] } });
  let ext = await list();
  ext.find((e) => e.PBX_TELEPHONE === PAID).chargeCalls = false;
  r = await http(sa.setCompanyExtensions, { params: { userId: admin._id }, body: { extensions: ext } });
  check("superadmin unticks: saved", r.code === 200 && (await entryOf(admin, PAID)).chargeCalls === false);
  check("agent copy follows superadmin", (await entryOf(agent, PAID)).chargeCalls === false);
  ext = (await list()).map(({ chargeCalls, ...rest }) => rest); // a caller that doesn't know the field
  await http(sa.setCompanyExtensions, { params: { userId: admin._id }, body: { extensions: ext } });
  check("field missing: previous value kept", (await entryOf(admin, PAID)).chargeCalls === false && (await entryOf(admin, FREE)).chargeCalls === false);
  ext = await list();
  ext.find((e) => e.PBX_TELEPHONE === PAID).chargeCalls = true;
  await http(sa.setCompanyExtensions, { params: { userId: admin._id }, body: { extensions: ext } });
  check("superadmin ticks again: admin + agent charged", (await entryOf(admin, PAID)).chargeCalls === true && (await entryOf(agent, PAID)).chargeCalls === true);
  ext = await list();
  ext.push({ extensionNumber: "1005", PBX_TELEPHONE: "971500000005", assignedDeviceId: String(A) });
  await http(sa.setCompanyExtensions, { params: { userId: admin._id }, body: { extensions: ext } });
  check("new extension defaults to charged", (await entryOf(admin, "971500000005")).chargeCalls === true);

  // ── review fixes ──
  // the admin's entry decides the rate; a stale agent copy is ignored
  await User.updateOne({ _id: agent._id }, { $set: { "assignedExtensions.0.perMinuteRate": 0.5 } }); // agent copy of PAID
  await setBalance(admin, 5);
  r = await pre(agent, PAID);
  check("stale agent rate ignored: destination rate used", r.body.ratePerMin === 0.1);
  // superadmin save also syncs prices to agent copies
  ext = await list();
  Object.assign(ext.find((e) => e.PBX_TELEPHONE === PAID), { perMinuteRate: 0.3, monthlyPrice: 6 });
  await http(sa.setCompanyExtensions, { params: { userId: admin._id }, body: { extensions: ext } });
  const syncedCopy = await entryOf(agent, PAID);
  check("agent copy gets superadmin prices", syncedCopy.perMinuteRate === 0.3 && syncedCopy.monthlyPrice === 6);
  check("rate now from admin entry", (await pre(agent, PAID)).body.ratePerMin === 0.3);
  // My Numbers / renewal price: admin's entry wins over the agent copy
  await User.updateOne({ _id: agent._id }, { $set: { "assignedExtensions.0.monthlyPrice": 9 } });
  const { getCompanyNumbers } = require("../../services/companyNumbers");
  const paidRow = (await getCompanyNumbers(admin._id)).find((n) => n.number === PAID);
  check("renewal price from admin entry", paidRow.ourMonthlyPrice === 6);
  // one number, one tick
  ext = await list();
  ext.push({ extensionNumber: "1006", PBX_TELEPHONE: PAID, assignedDeviceId: String(A), chargeCalls: false });
  r = await http(sa.setCompanyExtensions, { params: { userId: admin._id }, body: { extensions: ext } });
  check("same number, different ticks -> 400", r.code === 400 && /use the same number/.test(r.body.error));
  // free decided at call time survives a later re-tick (CDR import afterwards)
  await setBalance(admin, 5);
  await http(sa.setCompanyCallCharges, { params: { userId: admin._id }, body: { PBX_TELEPHONE: PAID, chargeCalls: false } });
  await minute(agent, PAID, "call-later");
  await http(sa.setCompanyCallCharges, { params: { userId: admin._id }, body: { PBX_TELEPHONE: PAID, chargeCalls: true } });
  r = await _calculateAndBill({ companyAdminId: admin._id, userId: agent._id, call_from: PAID, call_to: DEST, talk_time: 125, yeastarId: "call-later" });
  check("free at call time: not charged after re-tick", r === null && await balanceOf(admin) === 5);
  // real CDR: its id differs from the dialer's call id, matched by destination + time instead
  const moment = require("moment-timezone");
  const startNow = moment.tz(new Date(), process.env.YEASTAR_TZ || "Asia/Dubai").format("MM/DD/YYYY HH:mm:ss");
  await LiveCallBilling.deleteMany({ companyAdminId: admin._id }); // only this call in the time window
  await http(sa.setCompanyCallCharges, { params: { userId: admin._id }, body: { PBX_TELEPHONE: PAID, chargeCalls: false } });
  await minute(agent, PAID, "sdk-abc");
  await http(sa.setCompanyCallCharges, { params: { userId: admin._id }, body: { PBX_TELEPHONE: PAID, chargeCalls: true } });
  r = await _calculateAndBill({ companyAdminId: admin._id, userId: agent._id, call_from: PAID, call_to: DEST, talk_time: 125, yeastarId: "cdr-777", startTime: startNow });
  check("free call matched by time (different CDR id): not charged", r === null && await balanceOf(admin) === 5);
  // a free call from another number to the same destination does not cancel a charged call
  await LiveCallBilling.deleteMany({ companyAdminId: admin._id });
  await LiveCallBilling.create({ userId: agent._id, companyAdminId: admin._id, destination: DEST.replace(/\D/g, ""), didNumber: FREE, ratePerMin: 0, sdkCallId: "sdk-other", free: true });
  r = await _calculateAndBill({ companyAdminId: admin._id, userId: agent._id, call_from: PAID, call_to: DEST, talk_time: 125, yeastarId: "cdr-778", startTime: startNow });
  // after-call billing uses the destination rate table (0.1/min), 3 started minutes
  check("other number's free call ignored: charged call still billed", r && Math.abs(r.charges - 0.3) < 1e-9 && Math.abs(await balanceOf(admin) - 4.7) < 1e-9);
  await setBalance(admin, 5);

  // toggle endpoint
  r = await http(sa.setCompanyCallCharges, { params: { userId: admin._id }, body: { PBX_TELEPHONE: PAID, chargeCalls: false } });
  check("toggle: admin + agent copies updated", r.code === 200 && (await entryOf(admin, PAID)).chargeCalls === false && (await entryOf(agent, PAID)).chargeCalls === false);
  await http(sa.setCompanyCallCharges, { params: { userId: admin._id }, body: { PBX_TELEPHONE: PAID, chargeCalls: true } });
  check("toggle: bad value -> 400", (await http(sa.setCompanyCallCharges, { params: { userId: admin._id }, body: { PBX_TELEPHONE: PAID, chargeCalls: "no" } })).code === 400);
  check("toggle: unknown number -> 404", (await http(sa.setCompanyCallCharges, { params: { userId: admin._id }, body: { PBX_TELEPHONE: "123", chargeCalls: false } })).code === 404);
  check("toggle: not a company -> 404", (await http(sa.setCompanyCallCharges, { params: { userId: agent._id }, body: { PBX_TELEPHONE: PAID, chargeCalls: false } })).code === 404);

  // ── reassign: prices + flag come from the server, not the request ──
  await User.updateOne({ _id: agent._id }, { $set: { assignedExtensions: [] } });
  r = await http(adminUser.reassignExtension, { user: { _id: admin._id }, body: { fromAgentId: null, toAgentId: agent._id,
    extension: { extensionNumber: "1003", PBX_TELEPHONE: FREE, channels: 1, perMinuteRate: 0.00001, monthlyPrice: 0, chargeCalls: true } } });
  const moved = await entryOf(agent, FREE);
  check("reassign ok", r.code === 200);
  check("crafted per-minute rate ignored", moved?.perMinuteRate === 0.2 && moved?.monthlyPrice === 7);
  check("crafted chargeCalls ignored, flag carried", moved?.chargeCalls === false);
  check("moved number still free", await billing.chargesCallsFrom(admin._id, FREE) === false);
  r = await http(adminUser.reassignExtension, { user: { _id: admin._id }, body: { fromAgentId: agent._id, toAgentId: null,
    extension: { extensionNumber: "1003", PBX_TELEPHONE: FREE, channels: 1, perMinuteRate: 0.00001, chargeCalls: true } } });
  const back = await entryOf(admin, FREE);
  check("back to pool keeps rate + flag", r.code === 200 && back?.perMinuteRate === 0.2 && back?.chargeCalls === false);
  // agent-held number is listed for the superadmin and can be switched back on
  await http(adminUser.reassignExtension, { user: { _id: admin._id }, body: { fromAgentId: null, toAgentId: agent._id,
    extension: { extensionNumber: "1003", PBX_TELEPHONE: FREE, channels: 1 } } });
  r = await http(sa.getCompanyExtensions, { params: { userId: admin._id } });
  const held = (r.body.agentExtensions || []).find((e) => e.PBX_TELEPHONE === FREE);
  check("agent-held number listed with its tick", !!held && held.chargeCalls === false && held.agentName === "Ag Ent" && !(r.body.extensions || []).some((e) => e.PBX_TELEPHONE === FREE));
  await http(sa.setCompanyCallCharges, { params: { userId: admin._id }, body: { PBX_TELEPHONE: FREE, chargeCalls: true } });
  check("agent-held number charged again", await billing.chargesCallsFrom(admin._id, FREE) === true);

  await mongoose.disconnect();
  done();
})().catch((e) => { console.error(e); process.exit(1); });
