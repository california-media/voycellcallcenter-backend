// Calls from a number on a LOCAL (on-premise) device are never charged — company admin and agents.
// The superadmin's device record decides "local", never the pbxType copy on the extension entry.
// Run: node tests/call-charges/local-device.test.js   (needs mongod on 127.0.0.1:27998)
const S = require("../number-release/_setup");
const { connect, check, done, makeCompany, makeSuperadmin, makePurchasedNumber, mongoose } = S;
process.env.AWS_LAMBDA_FUNCTION_NAME = "test"; // skip local-only debug file writes
const User = require("../../models/userModel");
const CallRate = require("../../models/CallRate");
const billing = require("../../controllers/liveBillingController");
const { _calculateAndBill } = require("../../controllers/getYeasterCallHistoryController");

const oid = () => new mongoose.Types.ObjectId();
const http = async (handler, req) => {
  const out = { code: 200, body: null };
  const res = { status(c) { out.code = c; return this; }, json(b) { out.body = b; return this; } };
  await handler({ params: {}, body: {}, query: {}, ...req }, res);
  return out;
};
const DEST = "+971542396200";
const ADMIN_LOCAL = "+971585506071", AGENT_LOCAL = "+971585567260", ADMIN_CLOUD = "+971500000004";
const FAKE_LOCAL = "+971500000005";   // entry claims pbxType "local", but its device is cloud
const PBX_ONLY = "+971500000006";     // agent primary number only in PBXDetails, on the local device
const GONE_DEVICE = "+971500000007";  // device no longer exists
const LOCAL_DID = "+971500000008";    // purchased DID that is also an extension on the local device
const balanceOf = async (u) => (await User.findById(u._id).lean()).creditBalance;
const setBalance = (u, v) => User.updateOne({ _id: u._id }, { $set: { creditBalance: v } });
const pre = (u, num) => http(billing.preCallCheck, { user: { _id: u._id }, body: { destination: DEST, selectedDIDNumber: num } });
const minute = (u, num, id) => http(billing.deductLiveMinute, { user: { _id: u._id }, body: { destination: DEST, sdkCallId: id, selectedDIDNumber: num } });
// Live entries saved by older code have no chargeCalls field: write raw so it stays missing
const entry = (ext, tel, deviceId, extra = {}) => ({
  extensionNumber: ext, PBX_TELEPHONE: tel, assignedDeviceId: String(deviceId), pbxType: "local",
  channels: 1, monthlyPrice: 0, perMinuteRate: 0, inAdminPool: true, enabled: true, ...extra,
});

(async () => {
  await connect("call_charges_local_device");
  const LOCAL = oid(), CLOUD = oid();
  const superadmin = await makeSuperadmin();
  await User.updateOne({ _id: superadmin._id }, { $set: { PBXDevices: [
    { deviceId: LOCAL, deviceName: "voycell", pbxType: "local", isActive: true },
    { deviceId: CLOUD, deviceName: "Cloud PBX", pbxType: "cloud", isActive: true },
  ] } });
  await CallRate.create({ country: "UAE", prefix: "971", standardRate: 0.1862 });
  const { admin, agent } = await makeCompany({ withAgent: true });
  const raw = mongoose.connection.db.collection("users");
  await raw.updateOne({ _id: admin._id }, { $set: { assignedExtensions: [
    entry("2071", ADMIN_LOCAL, LOCAL, { perMinuteRate: 0.5 }), // a flat rate does not make a local number paid
    entry("2073", ADMIN_CLOUD, CLOUD, { pbxType: "cloud" }),
    entry("2074", FAKE_LOCAL, CLOUD),                          // stale/crafted pbxType "local" on a cloud device
    entry("2075", GONE_DEVICE, oid()),
    entry("2076", LOCAL_DID, LOCAL),
  ] } });
  await raw.updateOne({ _id: agent._id }, { $set: {
    assignedExtensions: [entry("2072", AGENT_LOCAL, LOCAL)],
    "PBXDetails.PBX_TELEPHONE": PBX_ONLY, "PBXDetails.PBX_EXTENSION_NUMBER": "2077", "PBXDetails.assignedDeviceId": LOCAL,
  } });
  await makePurchasedNumber(admin, LOCAL_DID);
  let r;

  // ── pre-call check at $0 ──
  await setBalance(admin, 0);
  r = await pre(admin, ADMIN_LOCAL);
  check("admin, local device, $0: can call, free", r.body.canCall === true && r.body.free === true && r.body.billing === false);
  r = await pre(agent, AGENT_LOCAL);
  check("agent, local device, $0: can call, free", r.body.canCall === true && r.body.free === true && r.body.billing === false);
  r = await pre(agent, PBX_ONLY);
  check("agent primary number (PBXDetails only) on local device: free", r.body.canCall === true && r.body.free === true);
  r = await pre(admin, ADMIN_CLOUD);
  check("cloud device, $0: still blocked", r.body.canCall === false && r.body.billing === true);
  r = await pre(admin, FAKE_LOCAL);
  check("entry says local but device is cloud: still blocked", r.body.canCall === false && r.body.billing === true);
  r = await pre(admin, GONE_DEVICE);
  check("device no longer exists: still blocked", r.body.canCall === false && r.body.billing === true);

  // ── per-minute charge ──
  await setBalance(admin, 5);
  r = await minute(admin, ADMIN_LOCAL, "sdk-a");
  check("admin, local device: minute not charged", r.body.success === false && r.body.reason === "free" && await balanceOf(admin) === 5);
  r = await minute(agent, AGENT_LOCAL, "sdk-g");
  check("agent, local device: minute not charged", r.body.success === false && r.body.reason === "free" && await balanceOf(admin) === 5);
  r = await minute(admin, ADMIN_CLOUD, "sdk-c");
  check("cloud device: minute charged", r.body.success === true && Math.abs(await balanceOf(admin) - (5 - 0.1862)) < 1e-9);

  // ── after-call (CDR) billing ──
  await setBalance(admin, 5);
  r = await _calculateAndBill({ companyAdminId: admin._id, userId: admin._id, call_from: LOCAL_DID, call_to: DEST, talk_time: 125, yeastarId: "cdr-local-did" });
  check("CDR: purchased DID on local device not charged", r === null && await balanceOf(admin) === 5);
  r = await _calculateAndBill({ companyAdminId: admin._id, userId: agent._id, call_from: AGENT_LOCAL, call_to: DEST, talk_time: 125, yeastarId: "sdk-g" });
  check("CDR: agent local call (live row free) not charged", r === null && await balanceOf(admin) === 5);

  // ── shared helper ──
  check("chargesCallsFrom: local number → false", (await billing.chargesCallsFrom(admin._id, AGENT_LOCAL)) === false);
  check("chargesCallsFrom: cloud number → true", (await billing.chargesCallsFrom(admin._id, ADMIN_CLOUD)) === true);

  await mongoose.disconnect();
  done();
})().catch((e) => { console.error(e); process.exit(1); });
