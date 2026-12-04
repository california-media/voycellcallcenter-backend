// Device-aware extension ownership: the same extension number may be used by different
// companies as long as it is on different PBX devices; one company uses a number on one device.
const User = require("../models/userModel");

const sid = (v) => (v == null || v === "" ? null : String(v));

function companyIdOf(user) {
  if (user.role === "user") return user.createdByWhichCompanyAdmin || null;
  return user._id;
}

function extensionDevicesOf(user, extensionNumber) {
  const num = String(extensionNumber);
  const ids = [];
  const pbx = user.PBXDetails;
  if (pbx && String(pbx.PBX_EXTENSION_NUMBER) === num) ids.push(sid(pbx.assignedDeviceId));
  for (const e of user.assignedExtensions || []) {
    if (String(e.extensionNumber) === num) ids.push(sid(e.assignedDeviceId));
  }
  return ids.filter(Boolean);
}

const fullName = (u) => `${u.firstname || ""} ${u.lastname || ""}`.trim();

async function deviceNameOf(deviceId) {
  const sa = await User.findOne({ "PBXDevices.deviceId": deviceId }, { PBXDevices: 1 }).lean();
  const dev = (sa?.PBXDevices || []).find((d) => String(d.deviceId) === String(deviceId));
  return dev?.deviceName || "this device";
}

async function describeHolder(holder) {
  let admin = holder;
  if (holder.role === "user" && holder.createdByWhichCompanyAdmin) {
    admin = (await User.findById(holder.createdByWhichCompanyAdmin, { firstname: 1, lastname: 1, userInfo: 1 }).lean()) || holder;
  }
  const ownerName = fullName(holder);
  const companyName = (admin.userInfo?.companyName || "").trim() || fullName(admin);
  return { ownerName, companyName };
}

// Until scripts/migrate-callhistory-device.js has run, CallHistory still has the old unique
// index on { yeastarId, extensionNumber }: two companies sharing a number on different devices
// would then collide on call records. Checked lazily, cached for 60 seconds.
const OLD_CALL_INDEX = "yeastarId_1_extensionNumber_1";
const MIGRATION_CACHE_MS = 60 * 1000;
let migrationCache = { at: 0, hasOldIndex: false };

function _resetMigrationCache() {
  migrationCache = { at: 0, hasOldIndex: false };
}

async function hasOldCallIndex() {
  const now = Date.now();
  if (migrationCache.at && now - migrationCache.at < MIGRATION_CACHE_MS) return migrationCache.hasOldIndex;
  const CallHistory = require("../models/CallHistory");
  let hasOldIndex;
  try {
    hasOldIndex = await CallHistory.collection.indexExists(OLD_CALL_INDEX);
  } catch (err) {
    if (err?.code !== 26 && err?.codeName !== "NamespaceNotFound") throw err;
    hasOldIndex = false; // no callhistories collection yet: nothing to collide with
  }
  migrationCache = { at: now, hasOldIndex };
  return hasOldIndex;
}

async function findExtensionConflict({ userId, extensionNumber, deviceId }) {
  const num = String(extensionNumber).trim();
  const dev = sid(deviceId);
  const target = await User.findById(userId, { role: 1, createdByWhichCompanyAdmin: 1 }).lean();
  if (!target) return null;
  const companyId = companyIdOf(target);

  const candidates = await User.find({
    _id: { $ne: userId },
    role: { $in: ["companyAdmin", "user"] },
    $or: [{ "PBXDetails.PBX_EXTENSION_NUMBER": num }, { "assignedExtensions.extensionNumber": num }],
  }, { firstname: 1, lastname: 1, role: 1, userInfo: 1, createdByWhichCompanyAdmin: 1, PBXDetails: 1, assignedExtensions: 1 }).lean();
  if (!candidates.length) return null;

  const groupQuery = companyId
    ? { $or: [{ _id: companyId }, { createdByWhichCompanyAdmin: companyId }] }
    : { _id: target._id }; // orphan agent: never match every user lacking createdByWhichCompanyAdmin
  const group = new Set((await User.find(groupQuery, { _id: 1 }).lean()).map((u) => String(u._id)));

  const other = [];
  const otherElsewhere = []; // other company, same number on another device
  const same = [];
  for (const c of candidates) {
    const devs = extensionDevicesOf(c, num);
    if (group.has(String(c._id))) {
      if (devs.some((d) => d !== dev)) same.push(c);
    } else if (devs.includes(dev)) {
      other.push(c);
    } else if (devs.length) {
      otherElsewhere.push(c);
    }
  }
  const pick = (list) => list.find((c) => c.role === "companyAdmin") || list[0];

  if (!other.length && otherElsewhere.length && (await hasOldCallIndex())) {
    const elsewhere = pick(otherElsewhere);
    const { ownerName, companyName } = await describeHolder(elsewhere);
    return {
      reason: "other_company",
      conflictUserId: String(elsewhere._id),
      message: `Extension ${num} is already used by ${companyName} (${ownerName}). The same number on another device can be used only after the call-log update has been run.`,
    };
  }

  const holder = pick(other) || pick(same);
  if (!holder) return null;
  const reason = other.length ? "other_company" : "same_company_other_device";
  const { ownerName, companyName } = await describeHolder(holder);

  if (reason === "other_company") {
    const deviceName = await deviceNameOf(dev);
    return {
      reason,
      conflictUserId: String(holder._id),
      message: `Extension ${num} is already used on ${deviceName} by ${companyName} (${ownerName}).`,
    };
  }
  const holderDev = extensionDevicesOf(holder, num).find((d) => d !== dev);
  const deviceName = await deviceNameOf(holderDev);
  return {
    reason,
    conflictUserId: String(holder._id),
    message: `Extension ${num} is already used in this company on ${deviceName} (by ${ownerName}). A company can use an extension number on one device only.`,
  };
}

async function validateExtensionList({ userId, extensions }) {
  const seen = new Set();
  for (const e of extensions || []) {
    const num = String(e.extensionNumber).trim();
    const dev = sid(e.assignedDeviceId);
    if (!dev) return `Device is required for extension ${num}.`;
    if (seen.has(num)) return `Extension ${num} is listed twice.`;
    seen.add(num);
    const conflict = await findExtensionConflict({ userId, extensionNumber: num, deviceId: dev });
    if (conflict) return conflict.message;
  }
  return null;
}

// Resolve which user owns an extension number (optionally on a given device).
// -> { user, entry: { assignedDeviceId, PBX_TELEPHONE, PBX_BASE_URL } } | { ambiguous: true } | null
async function findExtensionOwner({ extensionNumber, deviceId }) {
  const num = String(extensionNumber);
  const dev = sid(deviceId);
  const candidates = await User.find({
    $or: [{ "PBXDetails.PBX_EXTENSION_NUMBER": num }, { "assignedExtensions.extensionNumber": num }],
  }, { _id: 1, role: 1, createdByWhichCompanyAdmin: 1, PBXDetails: 1, assignedExtensions: 1 }).lean();
  if (!candidates.length) return null;

  // Matching entries per candidate: PBXDetails first, then assignedExtensions.
  const entriesOf = (u) => {
    const list = [];
    const pbx = u.PBXDetails;
    if (pbx && String(pbx.PBX_EXTENSION_NUMBER) === num) {
      list.push({ assignedDeviceId: pbx.assignedDeviceId, PBX_TELEPHONE: pbx.PBX_TELEPHONE, PBX_BASE_URL: pbx.PBX_BASE_URL, primary: true });
    }
    for (const e of u.assignedExtensions || []) {
      if (String(e.extensionNumber) === num) {
        list.push({ assignedDeviceId: e.assignedDeviceId, PBX_TELEPHONE: e.PBX_TELEPHONE, PBX_BASE_URL: e.PBX_BASE_URL, primary: false });
      }
    }
    return list;
  };
  const shape = ({ assignedDeviceId, PBX_TELEPHONE, PBX_BASE_URL }) => ({ assignedDeviceId, PBX_TELEPHONE, PBX_BASE_URL });

  if (!dev) {
    const companies = new Set(candidates.map((c) => String(companyIdOf(c))));
    if (companies.size > 1) return { ambiguous: true };
    const user = candidates.find((c) => c.PBXDetails && String(c.PBXDetails.PBX_EXTENSION_NUMBER) === num) || candidates[0];
    const es = entriesOf(user);
    return { user, entry: shape(es[0]) };
  }

  const pick = (matchFn) => {
    let found = null;
    for (const c of candidates) {
      const e = entriesOf(c).find(matchFn);
      if (e && (!found || (e.primary && !found.entry.primary))) found = { user: c, entry: e };
    }
    return found && { user: found.user, entry: shape(found.entry) };
  };
  const exact = pick((e) => sid(e.assignedDeviceId) === dev);
  if (exact) return exact;

  // Legacy fallback: entries with no device, only when all holders are in one company.
  const legacy = pick((e) => !sid(e.assignedDeviceId));
  if (!legacy) return null;
  const holders = candidates.filter((c) => entriesOf(c).some((e) => !sid(e.assignedDeviceId)));
  if (new Set(holders.map((c) => String(companyIdOf(c)))).size !== 1) return null;
  return legacy;
}

module.exports = { companyIdOf, extensionDevicesOf, findExtensionConflict, findExtensionOwner, validateExtensionList, _resetMigrationCache };
