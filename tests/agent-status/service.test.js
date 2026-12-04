// Agent status service. Run: node tests/agent-status/service.test.js
const S = require("../number-release/_setup");
const { connect, check, done, makeCompany, makeSuperadmin, mongoose } = S;
const User = require("../../models/userModel");
const PowerDialerSession = require("../../models/PowerDialerSession");
const AgentStatusLog = require("../../models/AgentStatusLog");
const { shownStatusOf, markStaleOffline, recordHeartbeat, setStatus, listCompanyStatuses } = require("../../services/agentStatusService");

const T = 150000, now = new Date("2026-11-19T10:00:00Z"), ago = (ms) => new Date(now - ms);
const logs = (u, reason) => AgentStatusLog.countDocuments({ userId: u._id || u, reason });
const setLastSeen = (u, d, status) => User.updateOne({ _id: u._id || u }, { $set: { "presence.lastSeenAt": d, "presence.status": status } });
const activeSession = (u) => PowerDialerSession.collection.insertOne({ agent_id: u._id || u, status: "active", createdAt: new Date() });
const sessionOf = (u) => PowerDialerSession.findOne({ agent_id: u._id || u });

(async () => {
  await connect("as_service");
  const X = await makeCompany({ withAgent: true });
  const Y = await makeCompany({ withAgent: true });
  const SA = await makeSuperadmin();
  X.agent2 = await User.create({ firstname: "Ag2", lastname: "Two", email: "ag2@test.local", password: "x", role: "user", createdByWhichCompanyAdmin: X.admin._id });
  const offlineAgent = await User.create({ firstname: "Off", lastname: "Line", email: "off@test.local", password: "x", role: "user", createdByWhichCompanyAdmin: X.admin._id });
  await User.updateOne({ _id: X.agent._id }, { $set: { "PBXDetails.PBX_EXTENSION_NUMBER": "1001", assignedExtensions: [{ extensionNumber: "1001", assignedDeviceId: "d1" }, { extensionNumber: "1002", assignedDeviceId: "d1" }] } });
  const A = X.agent._id, B = X.agent2._id;
  const xAgentIds = new Set([X.agent, X.agent2, offlineAgent].map((u) => String(u._id)));

  check("shown: no lastSeen -> offline", shownStatusOf({ status: "available" }, now) === "offline");
  check("shown: stale -> offline", shownStatusOf({ status: "available", lastSeenAt: ago(T + 1000) }, now) === "offline");
  check("shown: onCall -> busy", shownStatusOf({ status: "break", lastSeenAt: ago(1000), onCall: true }, now) === "busy");
  check("shown: break", shownStatusOf({ status: "break", lastSeenAt: ago(1000) }, now) === "break");

  let v = await recordHeartbeat({ userId: A, onCall: false, fresh: true, now });
  check("fresh heartbeat -> available + auto_available log", v.status === "available" && await logs(A, "auto_available") === 1);

  await setStatus({ actor: X.agent, targetUserId: A, status: "offline", now });
  check("non-fresh heartbeat keeps manual offline", (await recordHeartbeat({ userId: A, onCall: false, now })).status === "offline");

  await setStatus({ actor: X.agent, targetUserId: A, status: "break", now });
  check("break survives fresh", (await recordHeartbeat({ userId: A, onCall: false, fresh: true, now })).status === "break");

  await setLastSeen(B, ago(200000), "available"); await activeSession(B);
  await markStaleOffline([B], now); await markStaleOffline([B], now);
  const lg = await AgentStatusLog.find({ userId: B, reason: "auto_offline" });
  check("stale marked once", lg.length === 1 && +lg[0].at === +ago(200000) + T);
  const bu = await User.findById(B);
  check("stale statusSince/reason set atomically", +bu.presence.statusSince === +ago(200000) + T && bu.presence.offlineReason === "auto");
  check("auto offline pauses power dialer", (await sessionOf(B)).status === "paused");
  check("sleep then heartbeat returns available", (await recordHeartbeat({ userId: B, onCall: false, now })).status === "available");

  // exactly-once under concurrency
  const C = await User.create({ firstname: "C", lastname: "C", email: "c@test.local", password: "x", role: "user", createdByWhichCompanyAdmin: X.admin._id });
  await setLastSeen(C, ago(200000), "break");
  await Promise.all([markStaleOffline([C._id], now), markStaleOffline([C._id], now)]);
  check("concurrent stale marked once", await logs(C, "auto_offline") === 1);
  // legacy user without presence
  const legId = new mongoose.Types.ObjectId();
  await User.collection.insertOne({ _id: legId, firstname: "Leg", lastname: "Acy", email: "leg@test.local", password: "x", role: "user", createdByWhichCompanyAdmin: X.admin._id });
  await activeSession(legId);
  check("legacy: markStale changes nothing", await markStaleOffline([legId], now) === 0
    && await AgentStatusLog.countDocuments({ userId: legId }) === 0 && (await sessionOf(legId)).status === "active");
  check("legacy: fresh heartbeat -> available", (await recordHeartbeat({ userId: legId, onCall: false, fresh: true, now })).status === "available");
  await User.deleteOne({ _id: legId });

  await setStatus({ actor: X.agent, targetUserId: A, status: "available", now });
  check("onCall heartbeat -> busy", (await recordHeartbeat({ userId: A, onCall: true, now })).shownStatus === "busy");
  await recordHeartbeat({ userId: A, onCall: false, now });

  check("manager sets own online agent", (await setStatus({ actor: X.admin, targetUserId: X.agent, status: "lunch", now })).data.status === "lunch"
    && await logs(X.agent, "manager") === 1);
  check("manager on offline agent -> 409", (await setStatus({ actor: X.admin, targetUserId: offlineAgent, status: "available", now })).code === 409);
  check("other company -> 403", (await setStatus({ actor: Y.admin, targetUserId: X.agent, status: "break", now })).code === 403);
  check("agent on another agent -> 403", (await setStatus({ actor: X.agent, targetUserId: X.agent2, status: "break", now })).code === 403);
  check("invalid -> 400", (await setStatus({ actor: X.agent, targetUserId: A, status: "busy", now })).error === "Invalid status");
  // pause rules: break/lunch/offline pause an active power-dialer session, available does not
  for (const st of ["break", "lunch", "offline", "available"]) {
    await PowerDialerSession.deleteMany({ agent_id: A }); await activeSession(A);
    await setStatus({ actor: X.agent, targetUserId: A, status: st === "break" ? "available" : "break", now }); // ensure a change below
    await PowerDialerSession.deleteMany({ agent_id: A }); await activeSession(A);
    await setStatus({ actor: X.agent, targetUserId: A, status: st, now });
    const want = st === "available" ? "active" : "paused";
    check(`setStatus ${st} -> session ${want}`, (await sessionOf(A)).status === want);
  }
  // manager 409 leaves stored status unchanged
  const before409 = (await User.findById(offlineAgent)).presence.status;
  await setStatus({ actor: X.admin, targetUserId: offlineAgent, status: "break", now });
  check("manager 409 leaves stored status unchanged", (await User.findById(offlineAgent)).presence.status === before409);
  // manager offline stores offlineReason manager
  await setStatus({ actor: X.admin, targetUserId: A, status: "offline", now });
  check("manager offline stores offlineReason manager", (await User.findById(A)).presence.offlineReason === "manager");
  await setStatus({ actor: X.agent, targetUserId: A, status: "lunch", now });
  const n0 = await AgentStatusLog.countDocuments({ userId: A });
  await setStatus({ actor: X.agent, targetUserId: A, status: "lunch", now });
  check("same status -> no new log", n0 === await AgentStatusLog.countDocuments({ userId: A }));
  check("superadmin can change", !(await setStatus({ actor: SA, targetUserId: X.agent, status: "break", now })).error);

  xAgentIds.add(String(C._id));
  const L = await listCompanyStatuses({ actor: X.admin, now });
  check("list = own agents only, with fields", L.data.every((i) => xAgentIds.has(String(i.userId))) && "shownStatus" in L.data[0]);
  const me = L.data.find((i) => String(i.userId) === String(A));
  check("list extension numbers unique", me.extensionNumbers.join() === "1001,1002");
  check("superadmin list needs companyAdminId", (await listCompanyStatuses({ actor: SA, now })).error === "companyAdminId is required");
  check("superadmin list with id", (await listCompanyStatuses({ actor: SA, companyAdminId: X.admin._id, now })).data.length === 4);
  check("agent cannot list", (await listCompanyStatuses({ actor: X.agent, now })).code === 403);

  await mongoose.disconnect();
  done();
})().catch((e) => { console.error(e); process.exit(1); });
