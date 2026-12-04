const S = require("../number-release/_setup");
const { connect, check, done, makeCompany, makeSuperadmin, mongoose } = S;
const User = require("../../models/userModel");
const { findExtensionConflict, findExtensionOwner, validateExtensionList, companyIdOf, extensionDevicesOf } = require("../../services/extensionOwnership");

const oid = () => new mongoose.Types.ObjectId();
const ext = (extensionNumber, device) => ({ extensionNumber, PBX_TELEPHONE: "1", assignedDeviceId: device == null ? undefined : String(device) });
const setPool = (u, list) => User.updateOne({ _id: u._id }, { $set: { assignedExtensions: list } });

(async () => {
  await connect("ext_own");
  const A = oid(), B = oid();
  const sa = await makeSuperadmin();
  await User.updateOne({ _id: sa._id }, { $set: { PBXDevices: [
    { deviceId: A, deviceName: "Device A", isActive: true },
    { deviceId: B, deviceName: "Device B", isActive: true },
  ] } });

  const X = await makeCompany({ withAgent: true });
  const Y = await makeCompany({ companyName: "Beta Co" });
  const W = await makeCompany();
  const Z = await makeCompany();
  const V = await makeCompany();
  await setPool(X.admin, [ext("1003", A)]);
  await setPool(W.admin, [ext("4001", A)]);
  await User.updateOne({ _id: Z.admin._id }, { $set: { PBXDetails: { PBX_EXTENSION_NUMBER: "2001", assignedDeviceId: A } } });
  await User.updateOne({ _id: V.admin._id }, { $push: { assignedExtensions: { extensionNumber: "3001", PBX_TELEPHONE: "1" } } });

  // precedence fixtures
  const Q = await makeCompany({ companyName: "Quad Co" });
  await User.updateOne({ _id: X.admin._id }, { $push: { assignedExtensions: ext("6001", A) } });
  await setPool(Q.admin, [ext("6001", B)]);
  // company R: agent created before its admin, both hold 6002 on A
  const uq = Date.now();
  const rAgent = await User.create({ firstname: "Ag", lastname: "Ent", email: `ragent${uq}@test.local`, password: "x", role: "user", createdByWhichCompanyAdmin: oid() });
  const rAdmin = await User.create({ firstname: "Co", lastname: "Admin", email: `radmin${uq}@test.local`, password: "x", role: "companyAdmin", userInfo: { companyName: "Gamma Co" } });
  await User.updateOne({ _id: rAgent._id }, { $set: { createdByWhichCompanyAdmin: rAdmin._id, assignedExtensions: [ext("6002", A)] } });
  await setPool(rAdmin, [ext("6002", A)]);
  const orphan = await User.create({ firstname: "Or", lastname: "Phan", email: `orphan${uq}@test.local`, password: "x", role: "user" });

  console.log("helpers");
  check("companyIdOf admin", String(companyIdOf(X.admin)) === String(X.admin._id));
  check("companyIdOf agent", String(companyIdOf(X.agent)) === String(X.admin._id));
  const lean = await User.findById(Z.admin._id).lean();
  check("extensionDevicesOf PBXDetails", extensionDevicesOf(lean, "2001").join() === String(A));
  check("extensionDevicesOf none", extensionDevicesOf(lean, "9999").length === 0);

  console.log("findExtensionConflict");
  check("other company, other device → allowed",
    await findExtensionConflict({ userId: Y.admin._id, extensionNumber: "1003", deviceId: B }) === null);
  const c1 = await findExtensionConflict({ userId: Y.admin._id, extensionNumber: "1003", deviceId: A });
  check("other company, same device → other_company", c1?.reason === "other_company"
    && c1.message === "Extension 1003 is already used on Device A by Acme Co (Co Admin).");
  check("same company same device allowed",
    await findExtensionConflict({ userId: X.agent._id, extensionNumber: "1003", deviceId: A }) === null);
  const c2 = await findExtensionConflict({ userId: X.agent._id, extensionNumber: "1003", deviceId: B });
  check("same company other device → error", c2?.reason === "same_company_other_device"
    && c2.message === "Extension 1003 is already used in this company on Device A (by Co Admin). A company can use an extension number on one device only.");
  check("own old entry is not a conflict",
    await findExtensionConflict({ userId: W.admin._id, extensionNumber: "4001", deviceId: B }) === null);
  check("conflict found via PBXDetails",
    (await findExtensionConflict({ userId: Y.admin._id, extensionNumber: "2001", deviceId: String(A) }))?.reason === "other_company");
  check("legacy entry without device ignored",
    await findExtensionConflict({ userId: Y.admin._id, extensionNumber: "3001", deviceId: A }) === null);

  console.log("precedence and edge cases");
  const p1 = await findExtensionConflict({ userId: X.agent._id, extensionNumber: "6001", deviceId: B });
  check("other_company wins over same_company_other_device", p1?.reason === "other_company"
    && p1.message === "Extension 6001 is already used on Device B by Quad Co (Co Admin).");
  const p2 = await findExtensionConflict({ userId: Y.admin._id, extensionNumber: "6002", deviceId: A });
  check("companyAdmin holder preferred over agent", p2?.reason === "other_company"
    && p2.message === "Extension 6002 is already used on Device A by Gamma Co (Co Admin)." && p2.conflictUserId === String(rAdmin._id));
  const p3 = await findExtensionConflict({ userId: orphan._id, extensionNumber: "1003", deviceId: A });
  check("agent without company admin: other companies still conflict", p3?.reason === "other_company");

  console.log("validateExtensionList");
  check("list: missing device", await validateExtensionList({ userId: Y.admin._id,
    extensions: [{ extensionNumber: "2011", PBX_TELEPHONE: "1", assignedDeviceId: null }] }) === "Device is required for extension 2011.");
  check("list: listed twice", await validateExtensionList({ userId: Y.admin._id, extensions: [
    { extensionNumber: "5000", assignedDeviceId: A }, { extensionNumber: "5000", assignedDeviceId: B }] }) === "Extension 5000 is listed twice.");
  check("list: ok", await validateExtensionList({ userId: Y.admin._id,
    extensions: [{ extensionNumber: "1003", assignedDeviceId: B }] }) === null);
  check("list: conflict", (await validateExtensionList({ userId: Y.admin._id,
    extensions: [{ extensionNumber: "1003", assignedDeviceId: A }] }) || "").startsWith("Extension 1003 is already used"));

  console.log("whitespace in extension numbers");
  const w1 = await findExtensionConflict({ userId: Y.admin._id, extensionNumber: "1003 ", deviceId: A });
  check("conflict: trailing space still conflicts", w1?.reason === "other_company"
    && w1.message === "Extension 1003 is already used on Device A by Acme Co (Co Admin).");
  check("list: trailing space still conflicts", (await validateExtensionList({ userId: Y.admin._id,
    extensions: [{ extensionNumber: "1003 ", assignedDeviceId: A }] })) === "Extension 1003 is already used on Device A by Acme Co (Co Admin).");
  check("list: trailing space is listed twice", (await validateExtensionList({ userId: Y.admin._id, extensions: [
    { extensionNumber: "5000", assignedDeviceId: B }, { extensionNumber: "5000 ", assignedDeviceId: B }] })) === "Extension 5000 is listed twice.");

  console.log("old call-log index still present");
  const own = require("../../services/extensionOwnership");
  const calls = mongoose.connection.db.collection("callhistories");
  await calls.createIndex({ yeastarId: 1, extensionNumber: 1 }, { unique: true, name: "yeastarId_1_extensionNumber_1" });
  own._resetMigrationCache();
  const legacyMsg = "Extension 1003 is already used by Acme Co (Co Admin). The same number on another device can be used only after the call-log update has been run.";
  const m1 = await findExtensionConflict({ userId: Y.admin._id, extensionNumber: "1003", deviceId: B });
  check("old index: other company on another device blocked", m1?.reason === "other_company" && m1.message === legacyMsg
    && m1.conflictUserId === String(X.admin._id));
  check("old index: same device message unchanged",
    (await findExtensionConflict({ userId: Y.admin._id, extensionNumber: "1003", deviceId: A }))?.message === "Extension 1003 is already used on Device A by Acme Co (Co Admin).");
  check("old index: same company same device still allowed",
    await findExtensionConflict({ userId: X.agent._id, extensionNumber: "1003", deviceId: A }) === null);
  check("old index: same company other device unchanged",
    (await findExtensionConflict({ userId: X.agent._id, extensionNumber: "1003", deviceId: B }))?.reason === "same_company_other_device");
  check("old index: device-less legacy entry still ignored",
    await findExtensionConflict({ userId: Y.admin._id, extensionNumber: "3001", deviceId: A }) === null);
  check("old index: validateExtensionList uses it", (await validateExtensionList({ userId: Y.admin._id,
    extensions: [{ extensionNumber: "1003", assignedDeviceId: B }] })) === legacyMsg);
  await calls.dropIndex("yeastarId_1_extensionNumber_1");
  check("index check is cached",
    (await findExtensionConflict({ userId: Y.admin._id, extensionNumber: "1003", deviceId: B }))?.message === legacyMsg);
  own._resetMigrationCache();
  check("old index dropped: other company on another device allowed",
    await findExtensionConflict({ userId: Y.admin._id, extensionNumber: "1003", deviceId: B }) === null);
  await calls.drop();
  own._resetMigrationCache();
  check("no callhistories collection counts as migrated",
    await findExtensionConflict({ userId: Y.admin._id, extensionNumber: "1003", deviceId: B }) === null);

  console.log("findExtensionOwner");
  await User.updateOne({ _id: Y.admin._id }, { $push: { assignedExtensions: ext("1003", B) } });
  const o = await findExtensionOwner({ extensionNumber: "1003", deviceId: String(B) });
  check("owner by device B is Company Y", String(o.user._id) === String(Y.admin._id) && String(o.entry.assignedDeviceId) === String(B));
  check("owner by device A is Company X", String((await findExtensionOwner({ extensionNumber: "1003", deviceId: A })).user._id) === String(X.admin._id));
  check("no device + two companies -> ambiguous", (await findExtensionOwner({ extensionNumber: "1003" })).ambiguous === true);
  check("unknown -> null", (await findExtensionOwner({ extensionNumber: "7777", deviceId: A })) === null);
  const oz = await findExtensionOwner({ extensionNumber: "2001", deviceId: A });
  check("owner via PBXDetails", String(oz.user._id) === String(Z.admin._id) && String(oz.entry.assignedDeviceId) === String(A));
  const ol = await findExtensionOwner({ extensionNumber: "3001", deviceId: A });
  check("legacy device-less holder found when device matches nobody", String(ol?.user._id) === String(V.admin._id));
  check("no device, single company -> that owner", String((await findExtensionOwner({ extensionNumber: "4001" })).user._id) === String(W.admin._id));
  check("known number, device matches nobody, has devices -> null", (await findExtensionOwner({ extensionNumber: "4001", deviceId: B })) === null);

  done();
})().catch((e) => { console.error(e); process.exit(1); });
