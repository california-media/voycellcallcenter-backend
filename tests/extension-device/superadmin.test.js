const S = require("../number-release/_setup");
const { connect, check, done, stubs, makeCompany, makeSuperadmin, mongoose } = S;
const User = require("../../models/userModel");
process.env.AWS_LAMBDA_FUNCTION_NAME = "test";
const ctrl = require("../../controllers/admin/superAdminController");

const oid = () => new mongoose.Types.ObjectId();
const call = async (handler, { params = {}, body = {}, user } = {}) => {
  const out = { code: 200, body: null };
  const res = { status(c) { out.code = c; return this; }, json(b) { out.body = b; return this; } };
  await handler({ user, params, body, query: {} }, res);
  return out;
};

(async () => {
  await connect("ext_sa");
  const A = oid(), B = oid();
  const sa = await makeSuperadmin();
  await User.updateOne({ _id: sa._id }, { $set: { PBXDevices: [
    { deviceId: A, deviceName: "Device A", isActive: true },
    { deviceId: B, deviceName: "Device B", isActive: true, PBX_BASE_URL: "https://b.test/openapi/v1.0", PBX_USERNAME: "user-b",
      PBX_PASSWORD: "pass-b", PBX_SDK_ACCESS_ID: "sdk-id-b", PBX_SDK_ACCESS_KEY: "sdk-key-b", PBX_USER_AGENT: "agent-b" },
  ] } });
  const X = await makeCompany({ withAgent: true });
  const Y = await makeCompany({ withAgent: true, companyName: "Beta Co" });
  await User.updateOne({ _id: X.admin._id }, { $set: { assignedExtensions: [
    { extensionNumber: "1003", PBX_TELEPHONE: "971500000001", assignedDeviceId: String(A) }] } });
  stubs.reset();

  let r = await call(ctrl.setCompanyExtensions, { params: { userId: Y.admin._id }, body: { extensions: [
    { extensionNumber: "1003", PBX_TELEPHONE: "971500000003", assignedDeviceId: String(A) }] } });
  check("other company same device → 400", r.code === 400 && r.body.error.startsWith("Extension 1003 is already used on Device A"));
  r = await call(ctrl.setCompanyExtensions, { params: { userId: Y.admin._id }, body: { extensions: [
    { extensionNumber: "1003", PBX_TELEPHONE: "971500000003", assignedDeviceId: String(B) }] } });
  check("other company other device → saved", r.code === 200
    && (await User.findById(Y.admin._id)).assignedExtensions.some((e) => e.extensionNumber === "1003" && e.assignedDeviceId === String(B)));
  r = await call(ctrl.setCompanyExtensions, { params: { userId: X.agent._id }, body: { extensions: [
    { extensionNumber: "1003", PBX_TELEPHONE: "971500000001", assignedDeviceId: String(A) }] } });
  check("agent list save with shared ext", r.code === 200);
  stubs.reset();
  r = await call(ctrl.setCompanyExtensions, { params: { userId: Y.admin._id }, body: { extensions: [
    { extensionNumber: "2011", PBX_TELEPHONE: "971505264242", assignedDeviceId: null, monthlyPrice: 5, chargeOnAdd: true }] } });
  check("no charge when validation fails", r.code === 400 && r.body.error === "Device is required for extension 2011." && stubs.charges.length === 0);
  r = await call(ctrl.editCompanyAdminAndAgent, { body: { userId: Y.agent._id, extensionNumber: "1003", telephone: "971500000009", assignedDeviceId: String(A) } });
  check("edit agent: other company same device → 400", r.code === 400 && r.body.error.startsWith("Extension 1003 is already used on Device A"));

  // whitespace in the extension number is not a way around the checks
  r = await call(ctrl.setCompanyExtensions, { params: { userId: Y.admin._id }, body: { extensions: [
    { extensionNumber: "1003 ", PBX_TELEPHONE: "971500000003", assignedDeviceId: String(A) }] } });
  check("trailing space: other company same device → 400", r.code === 400 && r.body.error === "Extension 1003 is already used on Device A by Acme Co (Co Admin).");
  r = await call(ctrl.setCompanyExtensions, { params: { userId: Y.admin._id }, body: { extensions: [
    { extensionNumber: "7001", PBX_TELEPHONE: "971500007001", assignedDeviceId: String(B) },
    { extensionNumber: " 7001 ", PBX_TELEPHONE: "971500007002", assignedDeviceId: String(B) }] } });
  check("trailing space: listed twice → 400", r.code === 400 && r.body.error === "Extension 7001 is listed twice.");

  // main extension (PBXDetails) follows its pool entry to the new device in the same save
  const P = await makeCompany({ companyName: "Pea Co" });
  await User.updateOne({ _id: P.admin._id }, { $set: { PBXDetails: {
    PBX_EXTENSION_NUMBER: "7003", PBX_TELEPHONE: "971500007003", assignedDeviceId: A, PBX_BASE_URL: "https://a.test/openapi/v1.0",
    PBX_USERNAME: "user-a", PBX_PASSWORD: "pass-a", PBX_SDK_ACCESS_ID: "sdk-id-a", PBX_SDK_ACCESS_KEY: "sdk-key-a", PBX_USER_AGENT: "agent-a",
    PBX_EXTENSION_ID: "77", PBX_SIP_SECRET: "sip-secret" } } });
  r = await call(ctrl.setCompanyExtensions, { params: { userId: P.admin._id }, body: { extensions: [
    { extensionNumber: "7003", PBX_TELEPHONE: "971500007003", assignedDeviceId: String(B) }] } });
  const pAdmin = (await User.findById(P.admin._id).lean()).PBXDetails;
  check("pool save moves PBXDetails to the entry's device", r.code === 200 && String(pAdmin.assignedDeviceId) === String(B));
  check("PBXDetails device fields copied from the device", pAdmin.PBX_BASE_URL === "https://b.test/openapi/v1.0"
    && pAdmin.PBX_USERNAME === "user-b" && pAdmin.PBX_PASSWORD === "pass-b" && pAdmin.PBX_SDK_ACCESS_ID === "sdk-id-b"
    && pAdmin.PBX_SDK_ACCESS_KEY === "sdk-key-b" && pAdmin.PBX_USER_AGENT === "agent-b");
  check("PBXDetails extension id / SIP secret untouched", pAdmin.PBX_EXTENSION_ID === "77" && pAdmin.PBX_SIP_SECRET === "sip-secret"
    && pAdmin.PBX_EXTENSION_NUMBER === "7003");

  // edit agent without a device: the agent's own pool device wins over the company admin's main device
  const R = await makeCompany({ withAgent: true, companyName: "Arr Co" });
  await User.updateOne({ _id: R.admin._id }, { $set: { PBXDetails: { PBX_EXTENSION_NUMBER: "7100", PBX_TELEPHONE: "971500007100", assignedDeviceId: A } } });
  await User.updateOne({ _id: R.agent._id }, { $set: { assignedExtensions: [
    { extensionNumber: "7200", PBX_TELEPHONE: "971500007200", assignedDeviceId: String(B) }] } });
  r = await call(ctrl.editCompanyAdminAndAgent, { body: { userId: R.agent._id, extensionNumber: "7200", telephone: "971500007200" } });
  check("edit agent, no device: own pool device used", r.code === 200
    && String((await User.findById(R.agent._id).lean()).PBXDetails.assignedDeviceId) === String(B));
  done();
})().catch((e) => { console.error(e); process.exit(1); });
