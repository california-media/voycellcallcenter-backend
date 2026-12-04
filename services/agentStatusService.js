const crypto = require("crypto");
const User = require("../models/userModel");
const AgentStatusLog = require("../models/AgentStatusLog");

const HEARTBEAT_TIMEOUT_MS = 150000;
// Fixed statuses every company has; they cannot be renamed or removed.
const SYSTEM_META = {
  available: { label: "Available", color: "#22c55e" },
  busy: { label: "On Call", color: "#ef4444" },
  offline: { label: "Offline", color: "#9ca3af" },
};
// Used while a company has never saved its own list. Keys match step-1 data.
const DEFAULT_CUSTOM = [
  { key: "break", label: "Break", color: "#f59e0b" },
  { key: "lunch", label: "Lunch", color: "#3b82f6" },
];
const MAX_CUSTOM = 15;
const LABEL_MAX = 30;
const RESERVED_LABELS = ["available", "offline", "busy", "on call"];
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const UNKNOWN_COLOR = "#9ca3af";

const pauseDialer = async (agentId) => {
  // Lazy require: avoids any require cycle with the controllers
  const { pauseActiveSessionForAgent } = require("../controllers/powerDialerSessionController");
  try { await pauseActiveSessionForAgent(agentId); } catch (e) { console.warn("[agentStatus] pause power dialer failed:", e.message); }
};

const companyAdminIdOf = (u) => (u.role === "companyAdmin" ? u._id : u.createdByWhichCompanyAdmin) || null;
const nameOf = (u) => (u ? `${u.firstname || ""} ${u.lastname || ""}`.trim() : null);

// The company's own statuses (not the fixed ones). Never-saved list -> defaults.
async function customListOf(companyAdminId) {
  if (!companyAdminId) return DEFAULT_CUSTOM;
  const admin = await User.findById(companyAdminId).select("agentStatuses").lean();
  const list = admin && admin.agentStatuses;
  return Array.isArray(list) ? list.map(({ key, label, color }) => ({ key, label, color })) : DEFAULT_CUSTOM;
}

// Full menu, in display order: Available, company statuses, Offline.
const optionsOf = (customList) => [
  { key: "available", ...SYSTEM_META.available, system: true },
  ...customList.map((s) => ({ key: s.key, label: s.label, color: s.color, system: false })),
  { key: "offline", ...SYSTEM_META.offline, system: true },
];

// Label/colour for a status key. A deleted company status falls back to the
// snapshot saved on the person's presence, then to the step-1 defaults.
function metaOf(key, customList, presence) {
  if (SYSTEM_META[key]) return SYSTEM_META[key];
  const own = (customList || []).find((s) => s.key === key);
  if (own) return { label: own.label, color: own.color };
  const p = presence || {};
  if (p.status === key && p.statusLabel) return { label: p.statusLabel, color: p.statusColor || UNKNOWN_COLOR };
  const def = DEFAULT_CUSTOM.find((s) => s.key === key);
  if (def) return { label: def.label, color: def.color };
  return { label: String(key || "Offline"), color: UNKNOWN_COLOR };
}

function shownStatusOf(presence, now = new Date()) {
  const p = presence || {};
  if (!p.lastSeenAt || +now - +new Date(p.lastSeenAt) > HEARTBEAT_TIMEOUT_MS) return "offline";
  if (p.onCall) return "busy";
  return p.status || "offline";
}

async function markStaleOffline(userIds, now = new Date()) {
  const cutoff = new Date(+now - HEARTBEAT_TIMEOUT_MS);
  // $exists + $nin null: legacy users have no presence field and must never match
  const staleFilter = {
    "presence.status": { $exists: true, $nin: ["offline", null] },
    $or: [{ "presence.lastSeenAt": { $lt: cutoff } }, { "presence.lastSeenAt": null }],
  };
  // One read to find candidates; the conditional update below keeps it exactly-once
  const candidates = await User.find({ _id: { $in: userIds || [] }, ...staleFilter }).select("_id");
  let changed = 0;
  for (const { _id } of candidates) {
    const prev = await User.findOneAndUpdate(
      { _id, ...staleFilter },
      [{
        $set: {
          "presence.statusSince": { $add: [{ $ifNull: ["$presence.lastSeenAt", now] }, HEARTBEAT_TIMEOUT_MS] },
          "presence.status": "offline",
          "presence.statusLabel": null,
          "presence.statusColor": null,
          "presence.offlineReason": "auto",
          "presence.setBy": null,
          "presence.onCall": false,
          "presence.onCallSince": null,
        },
      }],
      { new: false }
    ).select("role createdByWhichCompanyAdmin presence");
    if (!prev) continue;
    const seen = prev.presence && prev.presence.lastSeenAt;
    const at = seen ? new Date(+seen + HEARTBEAT_TIMEOUT_MS) : now;
    const from = prev.presence.status;
    const companyList = await customListOf(companyAdminIdOf(prev));
    await AgentStatusLog.create({
      userId: prev._id, companyAdminId: companyAdminIdOf(prev), from, to: "offline",
      fromLabel: metaOf(from, companyList, prev.presence).label, toLabel: SYSTEM_META.offline.label,
      at, setBy: null, reason: "auto_offline",
    });
    await pauseDialer(prev._id);
    changed++;
  }
  return changed;
}

async function viewOf(user, now, customList) {
  const p = user.presence || {};
  let setByName = null;
  if (p.setBy && String(p.setBy) !== String(user._id)) {
    setByName = nameOf(await User.findById(p.setBy).select("firstname lastname")) || null;
  }
  const status = p.status || "offline";
  const shownStatus = shownStatusOf(p, now);
  const sm = metaOf(status, customList, p);
  const shm = metaOf(shownStatus, customList, p);
  return {
    status, shownStatus, statusSince: p.statusSince || null, setBy: p.setBy || null, setByName,
    statusLabel: sm.label, statusColor: sm.color, shownLabel: shm.label, shownColor: shm.color,
    options: optionsOf(customList),
  };
}

async function recordHeartbeat({ userId, onCall, fresh, now = new Date() }) {
  await markStaleOffline([userId], now);
  const user = await User.findById(userId).select("role createdByWhichCompanyAdmin presence firstname lastname");
  if (!user) return null;
  const p = user.presence || {};
  const set = { "presence.lastSeenAt": now, "presence.onCall": !!onCall };
  if (onCall && !p.onCall) set["presence.onCallSince"] = now;
  else if (!onCall) set["presence.onCallSince"] = null;
  const status = p.status || "offline";
  if (status === "offline" && (fresh || p.offlineReason === "auto")) {
    Object.assign(set, {
      "presence.status": "available", "presence.statusSince": now, "presence.setBy": null, "presence.offlineReason": null,
      "presence.statusLabel": null, "presence.statusColor": null,
    });
    await AgentStatusLog.create({
      userId: user._id, companyAdminId: companyAdminIdOf(user), from: "offline", to: "available",
      fromLabel: SYSTEM_META.offline.label, toLabel: SYSTEM_META.available.label,
      at: now, setBy: null, reason: "auto_available",
    });
  }
  const updated = await User.findByIdAndUpdate(userId, { $set: set }, { new: true }).select("presence firstname lastname");
  return viewOf(updated, now, await customListOf(companyAdminIdOf(user)));
}

async function setStatus({ actor, targetUserId, status, now = new Date() }) {
  if (typeof status !== "string" || !status || status === "busy") return { error: "Invalid status", code: 400 };
  await markStaleOffline([targetUserId], now);
  const target = await User.findById(targetUserId).select("role createdByWhichCompanyAdmin presence firstname lastname");
  if (!target) return { error: "User not found", code: 404 };
  const self = String(actor._id) === String(target._id);
  const allowed = self || actor.role === "superadmin" ||
    (actor.role === "companyAdmin" && String(target.createdByWhichCompanyAdmin) === String(actor._id));
  if (!allowed) return { error: "Access denied", code: 403 };
  // Valid = a fixed settable status, or one of the target's company statuses
  const customList = await customListOf(companyAdminIdOf(target));
  const custom = customList.find((s) => s.key === status);
  if (!custom && status !== "available" && status !== "offline") return { error: "Invalid status", code: 400 };
  if (!self && shownStatusOf(target.presence, now) === "offline") return { error: "Agent is offline", code: 409 };

  const from = (target.presence && target.presence.status) || "offline";
  const set = {};
  if (self) set["presence.lastSeenAt"] = now;
  if (from !== status) {
    Object.assign(set, {
      "presence.status": status,
      "presence.statusSince": now,
      "presence.setBy": actor._id,
      "presence.offlineReason": status === "offline" ? (self ? "manual" : "manager") : null,
      // Snapshot: keeps the name/colour if the company later deletes this status
      "presence.statusLabel": custom ? custom.label : null,
      "presence.statusColor": custom ? custom.color : null,
    });
  }
  let updated = target;
  if (Object.keys(set).length) updated = await User.findByIdAndUpdate(target._id, { $set: set }, { new: true }).select("presence firstname lastname");
  if (from !== status) {
    await AgentStatusLog.create({
      userId: target._id, companyAdminId: companyAdminIdOf(target), from, to: status,
      fromLabel: metaOf(from, customList, target.presence).label, toLabel: metaOf(status, customList).label,
      at: now, setBy: actor._id, reason: self ? "manual" : "manager",
    });
    if (status !== "available") await pauseDialer(target._id);
  }
  return { data: await viewOf(updated, now, customList) };
}

async function listCompanyStatuses({ actor, companyAdminId, now = new Date() }) {
  let adminId;
  if (actor.role === "companyAdmin") adminId = actor._id;
  else if (actor.role === "superadmin") {
    if (!companyAdminId) return { error: "companyAdminId is required", code: 400 };
    adminId = companyAdminId;
  } else return { error: "Access denied", code: 403 };

  const ids = (await User.find({ role: "user", createdByWhichCompanyAdmin: adminId }).select("_id")).map((u) => u._id);
  await markStaleOffline(ids, now);
  const customList = await customListOf(adminId);
  const agents = await User.find({ _id: { $in: ids } }).select("firstname lastname presence PBXDetails.PBX_EXTENSION_NUMBER assignedExtensions.extensionNumber");
  const setByIds = [...new Set(agents.map((a) => a.presence && a.presence.setBy).filter(Boolean).map(String))];
  const setters = new Map((await User.find({ _id: { $in: setByIds } }).select("firstname lastname")).map((u) => [String(u._id), nameOf(u)]));
  const data = agents.map((a) => {
    const p = a.presence || {};
    const exts = [a.PBXDetails && a.PBXDetails.PBX_EXTENSION_NUMBER, ...(a.assignedExtensions || []).map((e) => e.extensionNumber)].filter(Boolean);
    const status = p.status || "offline";
    const shownStatus = shownStatusOf(p, now);
    const sm = metaOf(status, customList, p);
    const shm = metaOf(shownStatus, customList, p);
    return {
      userId: a._id,
      name: nameOf(a),
      extensionNumbers: [...new Set(exts)],
      status,
      shownStatus,
      statusLabel: sm.label,
      statusColor: sm.color,
      shownLabel: shm.label,
      shownColor: shm.color,
      statusSince: p.statusSince || null,
      onCall: !!p.onCall,
      onCallSince: p.onCallSince || null,
      lastSeenAt: p.lastSeenAt || null,
      setByName: p.setBy && String(p.setBy) !== String(a._id) ? setters.get(String(p.setBy)) || null : null,
    };
  });
  return { data, options: optionsOf(customList) };
}

// ── Company status list (Settings → Agent Statuses) ───────────────────────────

async function getCompanyStatusList({ actor }) {
  if (actor.role !== "companyAdmin") return { error: "Access denied", code: 403 };
  const customList = await customListOf(actor._id);
  return { data: { statuses: customList, fixed: SYSTEM_META, max: MAX_CUSTOM } };
}

async function saveCompanyStatusList({ actor, statuses }) {
  if (actor.role !== "companyAdmin") return { error: "Access denied", code: 403 };
  if (!Array.isArray(statuses)) return { error: "Statuses must be a list", code: 400 };
  if (statuses.length > MAX_CUSTOM) return { error: `You can add up to ${MAX_CUSTOM} statuses`, code: 400 };

  const current = await customListOf(actor._id);
  const knownKeys = new Set(current.map((s) => s.key));
  const seenKeys = new Set();
  const seenLabels = new Set();
  const cleaned = [];
  for (const s of statuses) {
    if (!s || typeof s !== "object") return { error: "Each status needs a name", code: 400 };
    const label = typeof s.label === "string" ? s.label.trim().replace(/\s+/g, " ") : "";
    if (!label) return { error: "Each status needs a name", code: 400 };
    if (label.length > LABEL_MAX) return { error: `Status name must be ${LABEL_MAX} characters or less`, code: 400 };
    const lower = label.toLowerCase();
    if (RESERVED_LABELS.includes(lower)) return { error: `"${label}" is a fixed status and cannot be added`, code: 400 };
    if (seenLabels.has(lower)) return { error: `Status "${label}" is listed twice`, code: 400 };
    if (typeof s.color !== "string" || !COLOR_RE.test(s.color)) return { error: `Choose a valid colour for "${label}"`, code: 400 };
    let key = s.key;
    if (key !== undefined && key !== null && key !== "") {
      if (typeof key !== "string" || !knownKeys.has(key) || seenKeys.has(key)) return { error: "Unknown status", code: 400 };
    } else {
      do { key = `s_${crypto.randomBytes(4).toString("hex")}`; } while (knownKeys.has(key) || seenKeys.has(key));
    }
    seenKeys.add(key);
    seenLabels.add(lower);
    cleaned.push({ key, label, color: s.color.toLowerCase() });
  }
  await User.updateOne({ _id: actor._id }, { $set: { agentStatuses: cleaned } });
  // Refresh the name/colour snapshot of everyone on a kept status, so a later delete shows the latest name
  if (cleaned.length) {
    const people = { $or: [{ _id: actor._id }, { createdByWhichCompanyAdmin: actor._id }] };
    await User.bulkWrite(cleaned.map((s) => ({
      updateMany: {
        filter: { ...people, "presence.status": s.key },
        update: { $set: { "presence.statusLabel": s.label, "presence.statusColor": s.color } },
      },
    })));
  }
  return { data: { statuses: cleaned, fixed: SYSTEM_META, max: MAX_CUSTOM } };
}

// ── Status report: time and count per status over a date range ──────────────
// Status times come from AgentStatusLog (real instants, cut at day edges in `tz`).
// "On Call" comes from CallHistory talk time: its startTimeParsed holds the PBX's local
// clock stored as UTC, so the same calendar dates are used as UTC days there.
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_REPORT_DAYS = 92;

async function statusReport({ actor, companyAdminId, from, to, date, tz, now = new Date() }) {
  const moment = require("moment-timezone");
  const CallHistory = require("../models/CallHistory");
  let adminId;
  if (actor.role === "companyAdmin") adminId = actor._id;
  else if (actor.role === "superadmin") {
    if (!companyAdminId) return { error: "companyAdminId is required", code: 400 };
    adminId = companyAdminId;
  } else return { error: "Access denied", code: 403 };

  const zone = typeof tz === "string" && moment.tz.zone(tz) ? tz : "UTC";
  const today = moment.tz(now, zone).format("YYYY-MM-DD");
  const valid = (d) => typeof d === "string" && DATE_RE.test(d) && moment.tz(d, "YYYY-MM-DD", true, zone).isValid();
  // `date` = single day (older callers); otherwise from..to, inclusive
  let fromDay = valid(from) ? from : valid(date) ? date : today;
  let toDay = valid(to) ? to : valid(date) ? date : fromDay;
  if (toDay < fromDay) [fromDay, toDay] = [toDay, fromDay];
  const span = moment.tz(toDay, zone).diff(moment.tz(fromDay, zone), "days") + 1;
  if (span > MAX_REPORT_DAYS) return { error: `Pick at most ${MAX_REPORT_DAYS} days`, code: 400 };

  const startOf = (d) => moment.tz(d, "YYYY-MM-DD", zone).startOf("day").toDate();
  const days = [];
  for (let i = 0; i < span; i++) {
    const d = moment.tz(fromDay, "YYYY-MM-DD", zone).add(i, "days").format("YYYY-MM-DD");
    const s0 = startOf(d);
    const s1 = moment.tz(d, "YYYY-MM-DD", zone).add(1, "day").startOf("day").toDate();
    if (+s0 >= +now) break; // future days have nothing yet
    days.push({ date: d, start: s0, end: new Date(Math.min(+s1, +now)) });
  }
  const rangeStart = startOf(fromDay);
  const end = days.length ? days[days.length - 1].end : rangeStart;

  const customList = await customListOf(adminId);
  const columns = optionsOf(customList).map(({ key, label, color }) => ({ key, label, color }));
  const base = { from: fromDay, to: toDay, timezone: zone, date: fromDay, days: days.map((d) => d.date) };
  if (!days.length) return { data: { ...base, start: rangeStart, end: rangeStart, columns, agents: [], team: { totals: {}, daily: [] } } };

  const agents = await User.find({ role: "user", createdByWhichCompanyAdmin: adminId }).select("firstname lastname presence").lean();
  const ids = agents.map((a) => a._id);
  await markStaleOffline(ids, now);

  const rangeLogs = await AgentStatusLog.find({ userId: { $in: ids }, at: { $gte: rangeStart, $lt: end } }).sort({ at: 1, _id: 1 }).lean();
  const before = await AgentStatusLog.aggregate([
    { $match: { userId: { $in: ids }, at: { $lt: rangeStart } } },
    { $sort: { at: -1, _id: -1 } },
    { $group: { _id: "$userId", to: { $first: "$to" }, toLabel: { $first: "$toLabel" } } },
  ]);
  const beforeBy = new Map(before.map((b) => [String(b._id), b]));
  const logsBy = new Map();
  for (const l of rangeLogs) {
    const k = String(l.userId);
    if (!logsBy.has(k)) logsBy.set(k, []);
    logsBy.get(k).push(l);
  }

  const callStart = new Date(`${days[0].date}T00:00:00.000Z`);
  const callEnd = new Date(+new Date(`${days[days.length - 1].date}T00:00:00.000Z`) + 86400000);
  const calls = await CallHistory.aggregate([
    { $match: { userId: { $in: ids }, startTimeParsed: { $gte: callStart, $lt: callEnd }, talk_time: { $gt: 0 } } },
    { $group: {
      _id: { u: "$userId", d: { $dateToString: { format: "%Y-%m-%d", date: "$startTimeParsed", timezone: "UTC" } } },
      calls: { $sum: 1 }, seconds: { $sum: "$talk_time" },
    } },
  ]);
  const callsBy = new Map(); // userId -> Map(date -> {calls, ms})
  for (const c of calls) {
    const k = String(c._id.u);
    if (!callsBy.has(k)) callsBy.set(k, new Map());
    callsBy.get(k).set(c._id.d, { calls: c.calls, ms: c.seconds * 1000 });
  }

  const extraCols = new Map();
  const colorOf = (key) => metaOf(key, customList).color;
  const add = (bag, key, ms, count) => {
    if (!bag[key]) bag[key] = { ms: 0, count: 0 };
    bag[key].ms += ms;
    bag[key].count += count;
  };
  const teamTotals = {};
  const teamDaily = days.map((d) => ({ date: d.date, totals: {}, onCall: { calls: 0, ms: 0 } }));

  const rows = agents.map((a) => {
    const k = String(a._id);
    const logs = logsBy.get(k) || [];
    const prev = beforeBy.get(k);
    const startKey = prev ? prev.to : logs.length ? logs[0].from || "offline" : "offline";
    const startLabel = (prev ? prev.toLabel : logs.length ? logs[0].fromLabel : null) || metaOf(startKey, customList).label;
    const points = [{ at: rangeStart, key: startKey, label: startLabel }]
      .concat(logs.map((l) => ({ at: new Date(Math.max(+l.at, +rangeStart)), key: l.to, label: l.toLabel || metaOf(l.to, customList).label })));
    const segments = [];
    points.forEach((p, i) => {
      const segEnd = i + 1 < points.length ? points[i + 1].at : end;
      const ms = +segEnd - +p.at;
      if (ms <= 0) return;
      const last = segments[segments.length - 1];
      if (last && last.key === p.key) { last.to = segEnd; last.ms += ms; return; }
      segments.push({ key: p.key, label: p.label, color: colorOf(p.key), from: p.at, to: segEnd, ms });
    });

    const totals = {};
    const perDay = days.map((d) => ({ date: d.date, totals: {}, onCall: { calls: 0, ms: 0 } }));
    for (const seg of segments) {
      add(totals, seg.key, seg.ms, 1);
      if (!columns.some((c) => c.key === seg.key) && !extraCols.has(seg.key)) {
        extraCols.set(seg.key, { key: seg.key, label: seg.label, color: seg.color });
      }
      // split across days: a status running over midnight counts once on each day
      days.forEach((d, i) => {
        const ms = Math.min(+seg.to, +d.end) - Math.max(+seg.from, +d.start);
        if (ms > 0) {
          add(perDay[i].totals, seg.key, ms, 1);
          add(teamDaily[i].totals, seg.key, ms, 1);
        }
      });
    }
    for (const [key, t] of Object.entries(totals)) add(teamTotals, key, t.ms, t.count);

    const agentCalls = callsBy.get(k) || new Map();
    const onCall = { calls: 0, ms: 0 };
    perDay.forEach((d, i) => {
      const c = agentCalls.get(d.date);
      if (!c) return;
      d.onCall = { calls: c.calls, ms: c.ms };
      onCall.calls += c.calls;
      onCall.ms += c.ms;
      teamDaily[i].onCall.calls += c.calls;
      teamDaily[i].onCall.ms += c.ms;
    });
    const loggedInMs = Object.entries(totals).filter(([key]) => key !== "offline").reduce((sum, [, t]) => sum + t.ms, 0);
    return {
      userId: a._id,
      name: nameOf(a),
      totals,
      loggedInMs,
      onCall,
      days: perDay,
      // step-by-step view only for a single day
      timeline: days.length === 1 ? segments : [],
    };
  });
  rows.sort((x, y) => (x.name || "").localeCompare(y.name || ""));
  const teamOnCall = rows.reduce((acc, r) => ({ calls: acc.calls + r.onCall.calls, ms: acc.ms + r.onCall.ms }), { calls: 0, ms: 0 });
  // Statuses deleted since (still in the history) go before Offline
  const allColumns = [...columns.slice(0, -1), ...extraCols.values(), columns[columns.length - 1]];
  return {
    data: {
      ...base, start: rangeStart, end, columns: allColumns, agents: rows,
      team: { totals: teamTotals, onCall: teamOnCall, daily: teamDaily },
    },
  };
}

module.exports = {
  HEARTBEAT_TIMEOUT_MS, SYSTEM_META, DEFAULT_CUSTOM, MAX_CUSTOM,
  shownStatusOf, metaOf, optionsOf, customListOf, markStaleOffline, recordHeartbeat, setStatus, listCompanyStatuses,
  getCompanyStatusList, saveCompanyStatusList, statusReport,
};
