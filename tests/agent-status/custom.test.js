// Company-defined agent statuses (step 1b). Run: node tests/agent-status/custom.test.js
const S = require("../number-release/_setup");
const { connect, check, done, makeCompany, makeSuperadmin, mongoose } = S;
const User = require("../../models/userModel");
const PowerDialerSession = require("../../models/PowerDialerSession");
const AgentStatusLog = require("../../models/AgentStatusLog");
const ctrl = require("../../controllers/agentStatusController");
const {
  recordHeartbeat, setStatus, listCompanyStatuses, markStaleOffline, getCompanyStatusList, saveCompanyStatusList, customListOf,
} = require("../../services/agentStatusService");

const now = new Date("2026-11-19T10:00:00Z"), ago = (ms) => new Date(now - ms);
const call = async (handler, user, params = {}, body = {}, query = {}) => {
  const out = { code: 200, body: null };
  const res = { status(c) { out.code = c; return this; }, json(b) { out.body = b; return this; } };
  await handler({ user, params, body, query }, res);
  return out;
};
const save = (actor, statuses) => saveCompanyStatusList({ actor, statuses });
const keysOf = (opts) => opts.map((o) => o.key).join();

(async () => {
  await connect("as_custom");
  const X = await makeCompany({ withAgent: true });
  const Y = await makeCompany({ withAgent: true });
  const SA = await makeSuperadmin();
  const A = X.agent._id;
  let r;

  // ── defaults ──
  const fresh = await User.findById(X.admin._id).lean();
  check("new company: agentStatuses unset (not [])", fresh.agentStatuses === undefined);
  r = await getCompanyStatusList({ actor: X.admin });
  check("default list = Break, Lunch", r.data.statuses.map((s) => s.key).join() === "break,lunch" && r.data.max === 15);
  check("fixed busy label is On Call", r.data.fixed.busy.label === "On Call");
  let v = await recordHeartbeat({ userId: A, onCall: false, fresh: true, now });
  check("heartbeat options: available, break, lunch, offline", keysOf(v.options) === "available,break,lunch,offline");
  check("heartbeat labels", v.statusLabel === "Available" && v.shownColor === "#22c55e");
  check("onCall shown label On Call", (await recordHeartbeat({ userId: A, onCall: true, now })).shownLabel === "On Call");
  await recordHeartbeat({ userId: A, onCall: false, now });

  // ── access ──
  check("agent cannot read list", (await getCompanyStatusList({ actor: X.agent })).code === 403);
  check("agent cannot save list", (await save(X.agent, [])).code === 403);
  check("superadmin cannot save list", (await save(SA, [])).code === 403);

  // ── validation ──
  const bad = async (name, statuses, msg) => {
    const res = await save(X.admin, statuses);
    check(`invalid: ${name}`, res.code === 400 && (!msg || res.error === msg));
  };
  await bad("not a list", "x", "Statuses must be a list");
  await bad("over 15", Array.from({ length: 16 }, (_, i) => ({ label: `S${i}`, color: "#111111" })), "You can add up to 15 statuses");
  await bad("empty name", [{ label: "  ", color: "#111111" }], "Each status needs a name");
  await bad("long name", [{ label: "x".repeat(31), color: "#111111" }], "Status name must be 30 characters or less");
  await bad("reserved Available", [{ label: "available", color: "#111111" }]);
  await bad("reserved On Call", [{ label: "On  Call", color: "#111111" }]);
  await bad("reserved Busy", [{ label: "Busy", color: "#111111" }]);
  await bad("duplicate name", [{ label: "Prayer", color: "#111111" }, { label: "prayer", color: "#222222" }], 'Status "prayer" is listed twice');
  await bad("bad colour", [{ label: "Prayer", color: "red" }], 'Choose a valid colour for "Prayer"');
  await bad("unknown key", [{ key: "available", label: "Prayer", color: "#111111" }], "Unknown status");
  await bad("duplicate key", [{ key: "break", label: "Break", color: "#111111" }, { key: "break", label: "Rest", color: "#111111" }], "Unknown status");
  check("invalid save leaves list unset", (await User.findById(X.admin._id).lean()).agentStatuses === undefined);
  check("exactly 15 allowed", !(await save(Y.admin, Array.from({ length: 15 }, (_, i) => ({ label: `S${i}`, color: "#111111" })))).error);

  // ── add / rename / delete ──
  r = await save(X.admin, [{ key: "break", label: "Break", color: "#f59e0b" }, { key: "lunch", label: "Lunch", color: "#3b82f6" }, { label: " Prayer ", color: "#8B5CF6" }]);
  const prayer = r.data.statuses[2];
  check("new status gets s_ key, trimmed, lower-case colour", /^s_[0-9a-f]{8}$/.test(prayer.key) && prayer.label === "Prayer" && prayer.color === "#8b5cf6");
  check("agent can choose company status", !(await setStatus({ actor: X.agent, targetUserId: A, status: prayer.key, now })).error);
  let u = await User.findById(A).lean();
  check("snapshot saved", u.presence.status === prayer.key && u.presence.statusLabel === "Prayer" && u.presence.statusColor === "#8b5cf6");
  const log = await AgentStatusLog.findOne({ userId: A, to: prayer.key });
  check("log keeps labels", log.toLabel === "Prayer" && log.fromLabel === "Available");
  check("other company cannot use it", (await setStatus({ actor: Y.agent, targetUserId: Y.agent._id, status: prayer.key, now })).error === "Invalid status");
  check("busy cannot be chosen", (await setStatus({ actor: X.agent, targetUserId: A, status: "busy", now })).error === "Invalid status");

  // rename + recolour: shows at once
  await save(X.admin, [{ key: "break", label: "Break", color: "#f59e0b" }, { key: prayer.key, label: "Namaz", color: "#10b981" }]);
  v = await recordHeartbeat({ userId: A, onCall: false, now });
  check("rename shows at once", v.statusLabel === "Namaz" && v.statusColor === "#10b981" && v.status === prayer.key);
  check("lunch removed from options", keysOf(v.options) === `available,break,${prayer.key},offline`);
  check("old log keeps old name", (await AgentStatusLog.findById(log._id)).toLabel === "Prayer");

  // delete while agent is on it: they keep it, it leaves the menu
  await save(X.admin, [{ key: "break", label: "Break", color: "#f59e0b" }]);
  v = await recordHeartbeat({ userId: A, onCall: false, now });
  check("deleted status kept by agent (latest name)", v.status === prayer.key && v.statusLabel === "Namaz" && v.shownLabel === "Namaz");
  check("deleted status not in options", !v.options.some((o) => o.key === prayer.key));
  check("deleted status cannot be chosen again", (await setStatus({ actor: X.agent, targetUserId: A, status: prayer.key, now })).error === "Invalid status");
  const L = await listCompanyStatuses({ actor: X.admin, now });
  const item = L.data.find((i) => String(i.userId) === String(A));
  check("list item uses snapshot for deleted status", item.statusLabel === "Namaz" && item.shownLabel === "Namaz");
  check("list returns options", keysOf(L.options) === "available,break,offline");
  check("agent moves off deleted status", !(await setStatus({ actor: X.agent, targetUserId: A, status: "break", now })).error);
  u = await User.findById(A).lean();
  check("moving to Break saves its snapshot", u.presence.statusLabel === "Break");
  await setStatus({ actor: X.agent, targetUserId: A, status: "available", now });
  check("snapshot cleared on available", (await User.findById(A).lean()).presence.statusLabel === null);

  // empty list: only fixed statuses
  await save(X.admin, []);
  check("empty list saved as []", Array.isArray((await User.findById(X.admin._id).lean()).agentStatuses) && (await customListOf(X.admin._id)).length === 0);
  v = await recordHeartbeat({ userId: A, onCall: false, now });
  check("empty list: options available, offline", keysOf(v.options) === "available,offline");
  check("empty list: break now invalid", (await setStatus({ actor: X.agent, targetUserId: A, status: "break", now })).error === "Invalid status");

  // ── company status pauses the power dialer; stale filter handles company keys ──
  r = await save(X.admin, [{ label: "Meeting", color: "#0ea5e9" }]);
  const meeting = r.data.statuses[0].key;
  await PowerDialerSession.collection.insertOne({ agent_id: A, status: "active", createdAt: new Date() });
  await setStatus({ actor: X.agent, targetUserId: A, status: meeting, now });
  check("company status pauses power dialer", (await PowerDialerSession.findOne({ agent_id: A })).status === "paused");
  await User.updateOne({ _id: A }, { $set: { "presence.lastSeenAt": ago(200000) } });
  check("stale agent on company status goes offline", await markStaleOffline([A], now) === 1);
  const off = await AgentStatusLog.findOne({ userId: A, reason: "auto_offline" });
  u = await User.findById(A).lean();
  check("auto offline logs labels, clears snapshot", off.fromLabel === "Meeting" && off.toLabel === "Offline" && u.presence.statusLabel === null);
  // legacy user without presence still never matched
  const legId = new mongoose.Types.ObjectId();
  await User.collection.insertOne({ _id: legId, firstname: "L", lastname: "G", email: "lg-custom@test.local", password: "x", role: "user", createdByWhichCompanyAdmin: X.admin._id });
  check("legacy user never marked stale", await markStaleOffline([legId], now) === 0);

  // manager menu on Agents page uses company statuses
  await recordHeartbeat({ userId: A, onCall: false, fresh: true, now });
  check("manager can set company status", (await setStatus({ actor: X.admin, targetUserId: A, status: meeting, now })).data.statusLabel === "Meeting");
  check("manager cannot set other company's status", (await setStatus({ actor: Y.admin, targetUserId: Y.agent._id, status: meeting, now })).error === "Invalid status");

  // ── review fixes: snapshot follows renames; auto-offline logs the current name ──
  r = await save(X.admin, [{ label: "Prayer", color: "#111111" }]);
  const pk = r.data.statuses[0].key;
  await recordHeartbeat({ userId: A, onCall: false, fresh: true, now });
  await setStatus({ actor: X.agent, targetUserId: A, status: pk, now });
  await save(X.admin, [{ key: pk, label: "Namaz", color: "#222222" }]);
  await save(X.admin, [{ key: pk, label: "Salah", color: "#333333" }]);
  u = await User.findById(A).lean();
  check("rename refreshes snapshot", u.presence.statusLabel === "Salah" && u.presence.statusColor === "#333333");
  const yBefore = (await User.findById(Y.agent._id).lean()).presence || {};
  check("rename does not touch other companies", yBefore.statusLabel !== "Salah");
  await save(X.admin, []);
  check("deleted after renames shows latest name", (await recordHeartbeat({ userId: A, onCall: false, now })).statusLabel === "Salah");
  r = await save(X.admin, [{ label: "Prayer2", color: "#111111" }]);
  const pk2 = r.data.statuses[0].key;
  await setStatus({ actor: X.agent, targetUserId: A, status: pk2, now });
  await User.updateOne({ _id: A }, { $set: { "presence.lastSeenAt": ago(200000) } });
  await AgentStatusLog.deleteMany({ userId: A, reason: "auto_offline" });
  // rename without the agent changing status, then go stale: snapshot refreshed + log uses current list
  await save(X.admin, [{ key: pk2, label: "Namaz2", color: "#111111" }]);
  await markStaleOffline([A], now);
  check("auto offline logs current name", (await AgentStatusLog.findOne({ userId: A, reason: "auto_offline" })).fromLabel === "Namaz2");

  // ── HTTP shapes ──
  const routes = require("../../routes/agentStatusRoutes").stack.map((l) => `${Object.keys(l.route.methods)[0]} ${l.route.path}`);
  check("routes include statuses", routes.includes("get /statuses") && routes.includes("put /statuses"));
  r = await call(ctrl.listCompany, X.admin);
  check("http list: data array + top-level options", Array.isArray(r.body.data) && Array.isArray(r.body.options));
  r = await call(ctrl.saveStatusList, X.admin, {}, { statuses: [{ label: "Training", color: "#123456" }] });
  check("http save 200", r.code === 200 && r.body.data.statuses[0].label === "Training");
  r = await call(ctrl.saveStatusList, X.admin, {}, { statuses: [{ label: "Offline", color: "#123456" }] });
  check("http save reserved -> 400 message", r.code === 400 && r.body.message === '"Offline" is a fixed status and cannot be added');
  check("http get as agent -> 403", (await call(ctrl.getStatusList, X.agent)).code === 403);
  r = await call(ctrl.heartbeat, X.agent, {}, { onCall: false });
  check("http heartbeat has options, no top-level options", Array.isArray(r.body.data.options) && r.body.options === undefined);

  await mongoose.disconnect();
  done();
})().catch((e) => { console.error(e); process.exit(1); });
