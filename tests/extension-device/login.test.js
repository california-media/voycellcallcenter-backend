const S = require("../number-release/_setup");
const { connect, check, done, makeCompany, makeSuperadmin, mongoose } = S;
// Stubs before the controller loads (it keeps its own reference to getDeviceToken)
const tokenService = require("../../services/yeastarTokenService");
tokenService.getDeviceToken = async (deviceId) => `tok-${deviceId}`;
const axios = require("axios");
const signCalls = [];
const A_URL = "https://a.test/openapi/v1.0", B_URL = "https://b.test/openapi/v1.0";
axios.post = async (url) => {
  signCalls.push(url);
  if (url.startsWith(B_URL)) return { data: { errcode: 0, data: { sign: "SIGNED-ON-B" } } };
  return { data: { errcode: 20002, errmsg: "Device A refused" } };
};
const User = require("../../models/userModel");
const { getYeastarLoginSignature } = require("../../controllers/yeastarLoginController");

const oid = () => new mongoose.Types.ObjectId();
const login = async (user) => {
  const out = { code: 200, body: null };
  const res = { status(c) { out.code = c; return this; }, json(b) { out.body = b; return this; } };
  signCalls.length = 0;
  await getYeastarLoginSignature({ user: { _id: user._id }, body: {} }, res);
  return out;
};
const triedB = () => signCalls.some((u) => u.startsWith(B_URL));

(async () => {
  await connect("ext_login");
  const A = oid(), B = oid();
  const sa = await makeSuperadmin();
  await User.updateOne({ _id: sa._id }, { $set: { PBXDevices: [
    { deviceId: A, deviceName: "Device A", isActive: true, PBX_BASE_URL: A_URL },
    { deviceId: B, deviceName: "Device B", isActive: true, PBX_BASE_URL: B_URL },
  ] } });
  const X = await makeCompany({ withAgent: true });
  const Y = await makeCompany({ withAgent: true, companyName: "Beta Co" });
  // Company Y holds 1003 on device B
  await User.updateOne({ _id: Y.admin._id }, { $set: { assignedExtensions: [
    { extensionNumber: "1003", PBX_TELEPHONE: "971500000002", assignedDeviceId: String(B) }] } });

  // X's agent holds 1003 on device A, which refuses to sign
  await User.updateOne({ _id: X.agent._id }, { $set: { extensionStatus: true, assignedExtensions: [
    { extensionNumber: "1003", PBX_TELEPHONE: "971500000001", assignedDeviceId: String(A) }] } });
  let r = await login(X.agent);
  check("own device fails: another company's device is never tried", !triedB() && r.body?.status === "error");
  check("own device fails: that device's error is returned", r.code === 500 && r.body.message === "Device A refused");

  // X's admin has 1003 with no device at all
  await User.updateOne({ _id: X.admin._id }, { $set: { extensionStatus: true, PBXDetails: { PBX_EXTENSION_NUMBER: "1003" } } });
  r = await login(X.admin);
  check("no device: another company's device is never tried", !triedB());
  check("no device: 'No PBX device assigned' error", r.code === 400 && r.body.message === "No PBX device assigned. Please contact your administrator.");

  // Y's agent: main extension 1003 without a device, but its own pool entry has 1003 on B
  await User.updateOne({ _id: Y.agent._id }, { $set: { extensionStatus: true, PBXDetails: { PBX_EXTENSION_NUMBER: "1003" }, assignedExtensions: [
    { extensionNumber: "1003", PBX_TELEPHONE: "971500000002", assignedDeviceId: String(B) }] } });
  r = await login(Y.agent);
  check("fallback still signs on the user's own device", r.code === 200 && r.body.data.secret === "SIGNED-ON-B"
    && r.body.data.pbxURL === "https://b.test" && signCalls.every((u) => u.startsWith(B_URL)));
  done();
})().catch((e) => { console.error(e); process.exit(1); });
