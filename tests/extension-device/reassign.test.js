const S = require("../number-release/_setup");
const { connect, check, done, makeCompany, mongoose } = S;
const User = require("../../models/userModel");
const ctrl = require("../../controllers/admin/adminUserController");

const oid = () => new mongoose.Types.ObjectId();
const reassign = async (admin, body) => {
  const out = { code: 200, body: null };
  const res = { status(c) { out.code = c; return this; }, json(b) { out.body = b; return this; } };
  await ctrl.reassignExtension({ user: { _id: admin._id }, body }, res);
  return out;
};
const entriesOf = async (u) => (await User.findById(u._id).lean()).assignedExtensions || [];

(async () => {
  await connect("ext_reassign");
  const A = oid(), B = oid();
  const X = await makeCompany({ withAgent: true });
  const Y = await makeCompany({ companyName: "Beta Co" });
  await User.updateOne({ _id: X.admin._id }, { $set: { assignedExtensions: [
    { extensionNumber: "1003", PBX_TELEPHONE: "971500000001", assignedDeviceId: String(A) },
    { extensionNumber: "1004", PBX_TELEPHONE: "971500000004", assignedDeviceId: String(A) },
  ] } });
  await User.updateOne({ _id: Y.admin._id }, { $set: { assignedExtensions: [
    { extensionNumber: "2001", PBX_TELEPHONE: "971500000002", assignedDeviceId: String(B) }] } });

  // A device sent by the client is ignored: the company's own entry decides
  let r = await reassign(X.admin, { fromAgentId: null, toAgentId: X.agent._id,
    extension: { extensionNumber: "1003", PBX_TELEPHONE: "971500000001", assignedDeviceId: String(B), channels: 1 } });
  const got = (await entriesOf(X.agent)).find((e) => e.extensionNumber === "1003");
  check("crafted foreign device ignored", r.code === 200 && got?.assignedDeviceId === String(A));
  check("agent's main extension uses the company's device",
    String((await User.findById(X.agent._id).lean()).PBXDetails?.assignedDeviceId) === String(A));

  // Another company's extension cannot be pulled in
  r = await reassign(X.admin, { fromAgentId: null, toAgentId: X.agent._id,
    extension: { extensionNumber: "2001", PBX_TELEPHONE: "971500000002", assignedDeviceId: String(B), channels: 1 } });
  check("extension not in this company → 400", r.code === 400 && r.body.status === "error"
    && r.body.message === "Device is required for extension 2001.");
  check("nothing written for the foreign extension", !(await entriesOf(X.agent)).some((e) => e.extensionNumber === "2001"));

  // Mixed identity (own telephone, foreign extension number): the server's entry is what gets written
  r = await reassign(X.admin, { fromAgentId: null, toAgentId: X.agent._id,
    extension: { extensionNumber: "2001", PBX_TELEPHONE: "971500000004", assignedDeviceId: String(B), channels: 1 } });
  const ag = await entriesOf(X.agent);
  check("mixed identity: server entry written", r.code === 200 && !ag.some((e) => e.extensionNumber === "2001")
    && ag.some((e) => e.extensionNumber === "1004" && e.PBX_TELEPHONE === "971500000004" && e.assignedDeviceId === String(A)));

  // Returning to the pool keeps the device from the source agent's entry, not the request
  r = await reassign(X.admin, { fromAgentId: X.agent._id, toAgentId: null,
    extension: { extensionNumber: "1003", PBX_TELEPHONE: "971500000001", assignedDeviceId: String(B), channels: 1 } });
  const back = (await entriesOf(X.admin)).find((e) => e.extensionNumber === "1003");
  check("return to pool: device from the source agent's entry", r.code === 200 && back?.assignedDeviceId === String(A));
  done();
})().catch((e) => { console.error(e); process.exit(1); });
