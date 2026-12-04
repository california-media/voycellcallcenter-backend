const S = require("../number-release/_setup");
const { connect, check, done, mongoose } = S;
// Stubs before the controllers load (they keep their own reference to getDeviceToken)
const tokenService = require("../../services/yeastarTokenService");
const tokenCalls = [];
tokenService.getDeviceToken = async (deviceId) => { tokenCalls.push(String(deviceId)); return "tok"; };
const axios = require("axios");
const getCalls = [];
axios.get = async (url) => {
  getCalls.push(url);
  if (url.includes("/recording/download")) return { data: { download_resource_url: "/dl/rec.wav" } };
  return { data: Buffer.from("audio") };
};
const CallHistory = require("../../models/CallHistory");
const User = require("../../models/userModel");
const YeastarToken = require("../../models/YeastarToken");
const ctrl = require("../../controllers/getYeasterCallHistoryController");
const ai = require("../../controllers/aiController");

const oid = () => new mongoose.Types.ObjectId();
const call = async (handler, req) => {
  const out = { code: 200, body: null };
  const res = { status(c) { out.code = c; return this; }, json(b) { out.body = b; return this; } };
  await handler(req, res);
  return out;
};

(async () => {
  await connect("ext_cdr");
  await CallHistory.syncIndexes();
  const u1 = oid(), u2 = oid();
  check("index is device+id+ext unique", CallHistory.schema.indexes().some(([k, o]) =>
    o.unique && k.deviceId === 1 && k.yeastarId === 1 && k.extensionNumber === 1));
  await CallHistory.create({ userId: u1, extensionNumber: "1003", yeastarId: "500", deviceId: "devA" });
  let threw = false;
  try { await CallHistory.create({ userId: u2, extensionNumber: "1003", yeastarId: "500", deviceId: "devB" }); } catch { threw = true; }
  check("same id+ext on two devices both saved", !threw && (await CallHistory.countDocuments({ yeastarId: "500" })) === 2);
  check("finds own device record", !!(await ctrl.findExistingCall({ yeastarId: "500", extensionNumber: "1003", deviceId: "devA", companyUserIds: [u1] })));
  await CallHistory.collection.insertOne({ userId: u1, extensionNumber: "1004", yeastarId: "600" });
  check("legacy null record counts as existing", !!(await ctrl.findExistingCall({ yeastarId: "600", extensionNumber: "1004", deviceId: "devA", companyUserIds: [u1] })));
  check("other device not matched", !(await ctrl.findExistingCall({ yeastarId: "500", extensionNumber: "1003", deviceId: "devC", companyUserIds: [u1] })));

  // Company X's old record with no device must not hide Company Y's call with the same id + ext
  const xAdmin = oid(), xAgent = oid(), yAdmin = oid(), yAgent = oid();
  await CallHistory.collection.insertOne({ userId: xAgent, extensionNumber: "1003", yeastarId: "777", deviceId: null });
  check("other company's legacy null record does not hide the call",
    !(await ctrl.findExistingCall({ yeastarId: "777", extensionNumber: "1003", deviceId: "devB", companyUserIds: [yAdmin, yAgent] })));
  check("own company's legacy null record still counts",
    !!(await ctrl.findExistingCall({ yeastarId: "777", extensionNumber: "1003", deviceId: "devA", companyUserIds: [xAdmin, xAgent] })));

  // Recordings: the call record's own device wins after the extension moved to another device
  const devA = oid(), devB = oid();
  await YeastarToken.create([
    { deviceId: devA, access_token: "a", base_url: "https://a.test/openapi/v1.0" },
    { deviceId: devB, access_token: "b", base_url: "https://b.test/openapi/v1.0" },
  ]);
  const agent = await User.create({ firstname: "Ag", lastname: "Ent", email: `rec${Date.now()}@test.local`, password: "x", role: "user",
    assignedExtensions: [{ extensionNumber: "1003", PBX_TELEPHONE: "1", assignedDeviceId: String(devA), PBX_BASE_URL: "https://a.test/openapi/v1.0" }] });
  const moved = await CallHistory.create({ userId: agent._id, extensionNumber: "1003", yeastarId: "900", deviceId: String(devB), record_file: "rec.wav" });
  const legacy = await CallHistory.create({ userId: agent._id, extensionNumber: "1003", yeastarId: "901", deviceId: null, record_file: "old.wav" });

  tokenCalls.length = 0;
  let r = await call(ctrl.callRecordingDownload, { user: { _id: agent._id }, body: { record_file: "rec.wav", callHistoryId: String(moved._id) } });
  check("recording download uses the record's device", r.code === 200 && tokenCalls.join() === String(devB)
    && r.body.fileUrl.startsWith("https://b.test/dl/rec.wav"));
  tokenCalls.length = 0;
  r = await call(ctrl.callRecordingDownload, { user: { _id: agent._id }, body: { record_file: "old.wav", callHistoryId: String(legacy._id) } });
  check("recording download without record device falls back to the extension", r.code === 200 && tokenCalls.join() === String(devA)
    && r.body.fileUrl.startsWith("https://a.test/dl/rec.wav"));

  tokenCalls.length = 0; getCalls.length = 0;
  await ai.analyzeCall(moved._id, oid()).catch(() => {}); // fails later on the missing AI key, after the download
  check("AI recording download uses the record's device", tokenCalls.join() === String(devB)
    && getCalls.length > 0 && getCalls.every((u) => u.startsWith("https://b.test/")));
  tokenCalls.length = 0; getCalls.length = 0;
  await ai.analyzeCall(legacy._id, oid()).catch(() => {});
  check("AI recording download without record device falls back to the extension", tokenCalls.join() === String(devA)
    && getCalls.length > 0 && getCalls.every((u) => u.startsWith("https://a.test/")));
  await done();
})().catch((e) => { console.error(e); process.exit(1); });
