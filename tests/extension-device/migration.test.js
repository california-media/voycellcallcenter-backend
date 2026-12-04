const S = require("../number-release/_setup");
const { connect, check, done, mongoose } = S;
// The script must not load the CallHistory model (its load starts a startTimeParsed backfill that writes)
const mig = require("../../scripts/migrate-callhistory-device");
check("script does not load the CallHistory model",
  !Object.keys(require.cache).some((k) => k.endsWith(require("path").join("models", "CallHistory.js"))));
const CallHistory = require("../../models/CallHistory");
const User = require("../../models/userModel");

const oid = () => new mongoose.Types.ObjectId();
const OLD = "yeastarId_1_extensionNumber_1";
const NEW = "deviceId_1_yeastarId_1_extensionNumber_1";

(async () => {
  await connect("ext_mig");
  await CallHistory.init().catch(() => {});
  // Reset to the legacy state: only the old unique index exists
  await CallHistory.collection.dropIndexes().catch(() => {});
  await CallHistory.collection.createIndex({ yeastarId: 1, extensionNumber: 1 }, { unique: true, name: OLD });

  const u1 = oid(), u2 = oid(), u3 = oid(), u4 = oid(), u5 = oid();
  await User.collection.insertMany([
    { _id: u1, firstname: "A", lastname: "One", role: "user", assignedExtensions: [{ extensionNumber: "1003", assignedDeviceId: "devA" }] },
    { _id: u2, firstname: "B", lastname: "Two", role: "companyAdmin", PBXDetails: { PBX_EXTENSION_NUMBER: "1500", assignedDeviceId: oid() } },
    { _id: u3, firstname: "Ext", lastname: "NoDev ", role: "user", assignedExtensions: [{ extensionNumber: "2011", assignedDeviceId: null }] },
    { _id: u4, firstname: "Main", lastname: "NoDev", role: "companyAdmin", PBXDetails: { PBX_EXTENSION_NUMBER: "1700", assignedDeviceId: null } },
    { _id: u5, firstname: "Main", lastname: "Empty", role: "companyAdmin", PBXDetails: { PBX_EXTENSION_NUMBER: "", assignedDeviceId: null } },
  ]);
  await CallHistory.collection.insertMany([
    { userId: u1, extensionNumber: "1003", yeastarId: "1" },
    { userId: u1, extensionNumber: "9999", yeastarId: "2" },
    { userId: u2, extensionNumber: "1500", yeastarId: "3", deviceId: null },
  ]);
  const pbxDev = String((await User.collection.findOne({ _id: u2 })).PBXDetails.assignedDeviceId);

  let r = await mig.run({ apply: false });
  check("dry run writes nothing", r.oldIndex === "would-drop" && r.newIndex === "would-create" && (await CallHistory.countDocuments({ deviceId: "devA" })) === 0);
  check("dry run reports counts", r.backfilled === 2 && r.unresolved === 1 && r.duplicateKeys === 0);
  check("dry run reports unresolved by extension", JSON.stringify(r.unresolvedByExtension) === JSON.stringify([{ extensionNumber: "9999", count: 1 }]));
  r = await mig.run({ apply: true });
  check("backfilled 2, unresolved 1", r.backfilled === 2 && r.unresolved === 1 && r.duplicateKeys === 0);
  check("assignedExtensions device used", (await CallHistory.collection.findOne({ yeastarId: "1" })).deviceId === "devA");
  check("PBXDetails fallback used (string)", (await CallHistory.collection.findOne({ yeastarId: "3" })).deviceId === pbxDev);
  check("unresolved left untouched", !(await CallHistory.collection.findOne({ yeastarId: "2" })).deviceId);
  const names = (await CallHistory.collection.indexes()).map((i) => i.name);
  check("old index dropped, new present", !names.includes(OLD) && names.includes(NEW));
  check("reports ext without device", r.extensionsWithoutDevice.some((u) => u.extensionNumbers.includes("2011") && u.userId === String(u3) && u.name === "Ext NoDev"));
  check("reports main extension (PBXDetails) without device", r.extensionsWithoutDevice.some((u) => u.userId === String(u4) && u.extensionNumbers.join() === "1700"));
  check("empty main extension not reported", !r.extensionsWithoutDevice.some((u) => u.userId === String(u5)));
  check("apply reports unresolved by extension", r.unresolvedByExtension.length === 1 && r.unresolvedByExtension[0].extensionNumber === "9999" && r.unresolvedByExtension[0].count === 1);
  r = await mig.run({ apply: true });
  check("second apply is a no-op", r.oldIndex === "absent" && r.newIndex === "exists" && r.backfilled === 0 && r.unresolved === 1);

  // Duplicate pre-check: two records that end up with the same (device, call id, extension) after
  // the backfill. Only possible when the old index is not unique (here: a non-unique copy).
  await CallHistory.collection.dropIndexes();
  await CallHistory.collection.createIndex({ yeastarId: 1, extensionNumber: 1 }, { name: OLD });
  await CallHistory.collection.insertMany([
    { userId: u1, extensionNumber: "1003", yeastarId: "7", deviceId: "devA" },
    { userId: u1, extensionNumber: "1003", yeastarId: "7" }, // backfills to devA
  ]);
  r = await mig.run({ apply: false });
  check("dry run reports duplicateKeys", r.duplicateKeys === 1 && r.newIndex === "blocked-duplicates");
  r = await mig.run({ apply: true });
  const names2 = (await CallHistory.collection.indexes()).map((i) => i.name);
  check("apply with duplicates: no new index, old index kept", r.duplicateKeys === 1 && r.newIndex === "blocked-duplicates"
    && r.oldIndex === "kept" && names2.includes(OLD) && !names2.includes(NEW));
  await done();
})().catch((e) => { console.error(e); process.exit(1); });
