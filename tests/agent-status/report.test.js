// Agent status report. Run: node tests/agent-status/report.test.js
const S = require("../number-release/_setup");
const { connect, check, done, makeCompany, makeSuperadmin, mongoose } = S;
const User = require("../../models/userModel");
const AgentStatusLog = require("../../models/AgentStatusLog");
const CallHistory = require("../../models/CallHistory");
const ctrl = require("../../controllers/agentStatusController");
const { statusReport } = require("../../services/agentStatusService");

const Z = (s) => new Date(`2026-11-${s}Z`);
const now = Z("19T10:00:00"); // 14:00 in Dubai
const MIN = 60000, H = 60 * MIN;
const log = (u, at, from, to, extra = {}) => AgentStatusLog.create({ userId: u._id, companyAdminId: u.createdByWhichCompanyAdmin, from, to, at, reason: "manual", ...extra });
const call = (u, start, talk, id) => CallHistory.create({ userId: u._id, extensionNumber: "1001", yeastarId: id, talk_time: talk, startTimeParsed: start });
const rowOf = (rep, u) => rep.data.agents.find((a) => String(a.userId) === String(u._id));

(async () => {
  await connect("as_report");
  const X = await makeCompany({ withAgent: true });
  const Y = await makeCompany({ withAgent: true });
  const SA = await makeSuperadmin();
  const A = X.agent;
  const B = await User.create({ firstname: "Bee", lastname: "Two", email: "bee-rep@test.local", password: "x", role: "user", createdByWhichCompanyAdmin: X.admin._id });
  const C = await User.create({ firstname: "Cee", lastname: "Three", email: "cee-rep@test.local", password: "x", role: "user", createdByWhichCompanyAdmin: X.admin._id });
  // all online right now, so the report does not add auto-offline entries
  await User.updateMany({ _id: { $in: [A._id, B._id, C._id] } }, { $set: { "presence.lastSeenAt": new Date(+now - 10000) } });
  await User.updateOne({ _id: A._id }, { $set: { "presence.status": "available" } });
  await User.updateOne({ _id: B._id }, { $set: { "presence.status": "offline" } });

  await log(A, Z("18T19:00:00"), "available", "offline");                 // yesterday (Dubai 23:00)
  await log(A, Z("19T05:00:00"), "offline", "available");                 // 09:00
  await log(A, Z("19T07:00:00"), "available", "break", { toLabel: "Break" });
  await log(A, Z("19T07:15:00"), "break", "available");
  await log(A, Z("19T08:00:00"), "available", "break", { toLabel: "Break" });
  await log(A, Z("19T08:20:00"), "break", "available");
  await log(A, Z("19T09:00:00"), "available", "lunch", { toLabel: "Lunch" });
  await log(A, Z("19T09:30:00"), "lunch", "available");
  // C: a company status that was deleted later (not in the company list any more)
  await log(C, Z("19T06:00:00"), "offline", "available");
  await log(C, Z("19T07:00:00"), "available", "s_deadbeef", { toLabel: "Prayer" });
  await log(C, Z("19T07:10:00"), "s_deadbeef", "available");
  // calls: startTimeParsed holds the PBX's local clock as UTC (09:10 local = "T09:10Z")
  await call(A, Z("19T09:10:00"), 300, "c1");
  await call(A, Z("19T11:00:00"), 120, "c2");
  await call(A, Z("19T11:30:00"), 0, "c3-missed");
  await call(A, Z("18T23:59:00"), 600, "c4-yesterday");

  const rep = await statusReport({ actor: X.admin, date: "2026-11-19", tz: "Asia/Dubai", now });
  const a = rowOf(rep, A);
  check("day starts at local midnight", +rep.data.start === +Z("18T20:00:00") && +rep.data.end === +now && rep.data.from === "2026-11-19");
  check("logged in = not offline: 5 h", a.loggedInMs === 5 * H);
  check("offline before login: 9 h, once", a.totals.offline.ms === 9 * H && a.totals.offline.count === 1);
  check("available: 3 h 55 min, 4 times", a.totals.available.ms === 3 * H + 55 * MIN && a.totals.available.count === 4);
  check("break: 2 times, 35 min", a.totals.break.count === 2 && a.totals.break.ms === 35 * MIN);
  check("lunch: once, 30 min", a.totals.lunch.count === 1 && a.totals.lunch.ms === 30 * MIN);
  check("totals add up to the day so far", Object.values(a.totals).reduce((s, t) => s + t.ms, 0) === 14 * H);
  check("on call: 2 answered calls today, 7 min", a.onCall.calls === 2 && a.onCall.ms === 420 * 1000);
  check("timeline in order with labels", a.timeline.map((t) => t.label).join() === "Offline,Available,Break,Available,Break,Available,Lunch,Available"
    && +a.timeline[2].from === +Z("19T07:00:00") && a.timeline[2].ms === 15 * MIN);
  const b = rowOf(rep, B);
  check("no history: offline all day so far", b.totals.offline.ms === 14 * H && b.timeline.length === 1 && b.onCall.calls === 0);
  const c = rowOf(rep, C);
  check("deleted status shown by its saved name", c.totals.s_deadbeef.ms === 10 * MIN && c.timeline.some((t) => t.label === "Prayer"));
  const keys = rep.data.columns.map((x) => x.key);
  check("columns: available, company, deleted, offline", keys.join() === "available,break,lunch,s_deadbeef,offline");
  check("only own agents", rep.data.agents.length === 3 && !rowOf(rep, Y.agent));

  // previous day ends at its own midnight, not now
  const y = await statusReport({ actor: X.admin, date: "2026-11-18", tz: "Asia/Dubai", now });
  const ya = rowOf(y, A);
  check("previous day: full 24 h window", +y.data.end === +Z("18T20:00:00") && Object.values(ya.totals).reduce((s, t) => s + t.ms, 0) === 24 * H);
  check("previous day: offline from 23:00 local", ya.totals.offline.ms === 1 * H);
  // future date and bad input
  check("future date: empty", (await statusReport({ actor: X.admin, date: "2026-12-01", tz: "Asia/Dubai", now })).data.agents.length === 0);
  const bad = await statusReport({ actor: X.admin, date: "nope", tz: "Not/AZone", now });
  check("bad date/tz: today in UTC", bad.data.date === "2026-11-19" && bad.data.timezone === "UTC");
  check("impossible date falls back to today", (await statusReport({ actor: X.admin, date: "2026-02-31", tz: "UTC", now })).data.date === "2026-11-19");

  // ── date range ──
  const R = await statusReport({ actor: X.admin, from: "2026-11-18", to: "2026-11-19", tz: "Asia/Dubai", now });
  const ra = rowOf(R, A);
  check("range: two days listed", R.data.days.join() === "2026-11-18,2026-11-19" && ra.days.length === 2);
  check("range: totals cover 38 h", Object.values(ra.totals).reduce((s, t) => s + t.ms, 0) === 38 * H);
  check("range: offline over midnight = one stretch, 10 h", ra.totals.offline.count === 1 && ra.totals.offline.ms === 10 * H);
  check("range: per day split (1 h + 9 h offline)", ra.days[0].totals.offline.ms === 1 * H && ra.days[1].totals.offline.ms === 9 * H);
  check("range: break only on day 2", !ra.days[0].totals.break && ra.days[1].totals.break.count === 2);
  check("range: calls per day", ra.days[0].onCall.calls === 1 && ra.days[0].onCall.ms === 600000 && ra.days[1].onCall.calls === 2 && ra.onCall.calls === 3);
  check("range: no step-by-step for many days", ra.timeline.length === 0);
  check("range: team daily + totals", R.data.team.daily.length === 2 && R.data.team.totals.break.count === 2 && R.data.team.onCall.calls === 3);
  check("range: dates swapped are fixed", (await statusReport({ actor: X.admin, from: "2026-11-19", to: "2026-11-18", tz: "Asia/Dubai", now })).data.days.length === 2);
  check("range: future days cut off", (await statusReport({ actor: X.admin, from: "2026-11-19", to: "2026-11-25", tz: "Asia/Dubai", now })).data.days.join() === "2026-11-19");
  const tooLong = await statusReport({ actor: X.admin, from: "2026-01-01", to: "2026-11-19", tz: "Asia/Dubai", now });
  check("range: over 92 days -> 400", tooLong.code === 400 && tooLong.error === "Pick at most 92 days");

  // access
  check("agent cannot see report", (await statusReport({ actor: A, now })).code === 403);
  check("superadmin needs companyAdminId", (await statusReport({ actor: SA, now })).code === 400);
  check("superadmin with id", (await statusReport({ actor: SA, companyAdminId: X.admin._id, date: "2026-11-19", tz: "Asia/Dubai", now })).data.agents.length === 3);
  const out = { code: 200, body: null };
  const res = { status(cd) { out.code = cd; return this; }, json(bd) { out.body = bd; return this; } };
  await ctrl.report({ user: X.admin, query: { date: "2026-11-19", tz: "Asia/Dubai" }, params: {}, body: {} }, res);
  check("http report 200", out.code === 200 && Array.isArray(out.body.data.agents) && Array.isArray(out.body.data.columns));
  const routes = require("../../routes/agentStatusRoutes").stack.map((l) => `${Object.keys(l.route.methods)[0]} ${l.route.path}`);
  check("route get /report", routes.includes("get /report"));

  await mongoose.disconnect();
  done();
})().catch((e) => { console.error(e); process.exit(1); });
