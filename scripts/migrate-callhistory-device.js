/**
 * migrate-callhistory-device.js
 *
 * One-time migration for per-device call-record uniqueness:
 *  1. Backfills CallHistory.deviceId for legacy records (from the owning user's device).
 *  2. Creates unique index { deviceId, yeastarId, extensionNumber } and drops the old
 *     { yeastarId, extensionNumber } unique index — unless records would collide on the new
 *     index (duplicateKeys > 0); then both indexes are left as they are.
 *  3. Reports companyAdmin/user extensions that have no device (pool entries and PBXDetails),
 *     and which extensions the records left without a device belong to.
 *
 * Uses the raw collections only: loading the Mongoose models would start their own
 * background writes (e.g. the CallHistory startTimeParsed backfill).
 *
 * Usage (from the backend folder):
 *   node scripts/migrate-callhistory-device.js           # dry run
 *   node scripts/migrate-callhistory-device.js --apply   # write changes
 */
const mongoose = require("mongoose");

const OLD_INDEX = "yeastarId_1_extensionNumber_1";
const NEW_INDEX = "deviceId_1_yeastarId_1_extensionNumber_1";
const NEW_KEY = { deviceId: 1, yeastarId: 1, extensionNumber: 1 };
const noDevice = { $in: [null, ""] };

function resolveDevice(user, extensionNumber) {
  if (!user) return null;
  const ext = String(extensionNumber);
  const entry = (user.assignedExtensions || []).find(
    (e) => String(e.extensionNumber) === ext && e.assignedDeviceId
  );
  if (entry) return String(entry.assignedDeviceId);
  const pbx = user.PBXDetails;
  if (pbx && pbx.assignedDeviceId && String(pbx.PBX_EXTENSION_NUMBER) === ext) {
    return String(pbx.assignedDeviceId);
  }
  return null;
}

async function run({ apply = false } = {}) {
  const db = mongoose.connection.db;
  const callHistories = db.collection("callhistories");
  const users = db.collection("users");

  // 1. Backfill
  const legacy = await callHistories
    .find({ deviceId: noDevice }, { projection: { userId: 1, extensionNumber: 1 } })
    .toArray();
  const userIds = [...new Set(legacy.map((d) => String(d.userId)))].map(
    (id) => new mongoose.Types.ObjectId(id)
  );
  const owners = await users
    .find({ _id: { $in: userIds } }, { projection: { assignedExtensions: 1, PBXDetails: 1 } })
    .toArray();
  const byId = new Map(owners.map((u) => [String(u._id), u]));

  const ops = [];
  const backfillTo = new Map(); // record _id -> device it gets
  const unresolvedCounts = new Map(); // extensionNumber -> records left without a device
  let unresolved = 0;
  for (const doc of legacy) {
    const dev = resolveDevice(byId.get(String(doc.userId)), doc.extensionNumber);
    if (dev) {
      ops.push({ updateOne: { filter: { _id: doc._id }, update: { $set: { deviceId: dev } } } });
      backfillTo.set(String(doc._id), dev);
    } else {
      unresolved++;
      const ext = String(doc.extensionNumber);
      unresolvedCounts.set(ext, (unresolvedCounts.get(ext) || 0) + 1);
    }
  }
  const unresolvedByExtension = [...unresolvedCounts]
    .map(([extensionNumber, count]) => ({ extensionNumber, count }))
    .sort((a, b) => b.count - a.count || a.extensionNumber.localeCompare(b.extensionNumber));

  // Duplicate pre-check: groups of (device after the backfill, yeastarId, extensionNumber) with
  // more than one record would make the new unique index fail. They share yeastarId +
  // extensionNumber, so only those groups need a closer look.
  const sameCallGroups = await callHistories
    .aggregate(
      [
        { $group: { _id: { y: "$yeastarId", e: "$extensionNumber" }, n: { $sum: 1 }, docs: { $push: { id: "$_id", d: "$deviceId" } } } },
        { $match: { n: { $gt: 1 } } },
      ],
      { allowDiskUse: true }
    )
    .toArray();
  let duplicateKeys = 0;
  for (const g of sameCallGroups) {
    const perDevice = new Map();
    for (const { id, d } of g.docs) {
      const dev = backfillTo.has(String(id)) ? backfillTo.get(String(id)) : d;
      const key = dev == null ? "null" : `v:${dev}`; // missing and null are the same index key
      perDevice.set(key, (perDevice.get(key) || 0) + 1);
    }
    for (const n of perDevice.values()) if (n > 1) duplicateKeys++;
  }

  if (apply && ops.length) await callHistories.bulkWrite(ops, { ordered: false });

  // 2. Indexes (left alone while duplicates exist)
  const names = (await callHistories.indexes()).map((i) => i.name);
  let newIndex;
  let oldIndex;
  if (duplicateKeys > 0) {
    newIndex = "blocked-duplicates";
    oldIndex = names.includes(OLD_INDEX) ? "kept" : "absent";
  } else {
    if (names.includes(NEW_INDEX)) newIndex = "exists";
    else if (!apply) newIndex = "would-create";
    else {
      await callHistories.createIndex(NEW_KEY, { unique: true, name: NEW_INDEX });
      newIndex = "created";
    }
    if (!names.includes(OLD_INDEX)) oldIndex = "absent";
    else if (!apply) oldIndex = "would-drop";
    else {
      await callHistories.dropIndex(OLD_INDEX);
      oldIndex = "dropped";
    }
  }

  // 3. Report: pool entries without a device, and main extensions (PBXDetails) without one
  const people = await users
    .find(
      {
        role: { $in: ["companyAdmin", "user"] },
        $or: [
          { assignedExtensions: { $elemMatch: { assignedDeviceId: { $in: [null, ""] } } } },
          { "PBXDetails.PBX_EXTENSION_NUMBER": { $nin: [null, ""] }, "PBXDetails.assignedDeviceId": { $in: [null, ""] } },
        ],
      },
      { projection: { firstname: 1, lastname: 1, assignedExtensions: 1, PBXDetails: 1 } }
    )
    .toArray();
  const extensionsWithoutDevice = people.map((u) => {
    const extensionNumbers = (u.assignedExtensions || [])
      .filter((e) => !e.assignedDeviceId)
      .map((e) => String(e.extensionNumber));
    const pbx = u.PBXDetails;
    if (pbx && pbx.PBX_EXTENSION_NUMBER && !pbx.assignedDeviceId && !extensionNumbers.includes(String(pbx.PBX_EXTENSION_NUMBER))) {
      extensionNumbers.push(String(pbx.PBX_EXTENSION_NUMBER));
    }
    return {
      userId: String(u._id),
      name: `${u.firstname || ""} ${u.lastname || ""}`.trim(),
      extensionNumbers,
    };
  });

  return { backfilled: ops.length, unresolved, unresolvedByExtension, duplicateKeys, newIndex, oldIndex, extensionsWithoutDevice };
}

module.exports = { run };

if (require.main === module) {
  require("dotenv").config({ path: require("path").join(__dirname, "../.env") });
  (async () => {
    const apply = process.argv.includes("--apply");
    // autoIndex off: this connection must never build schema indexes on its own
    await mongoose.connect(process.env.MONGO_URL, { serverSelectionTimeoutMS: 10000, autoIndex: false });
    const result = await run({ apply });
    console.log(JSON.stringify({ apply, ...result }, null, 2));
    await mongoose.disconnect();
    process.exit(0);
  })().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
