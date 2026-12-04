// Agent status HTTP layer. Run: node tests/agent-status/http.test.js
const S = require("../number-release/_setup");
const { connect, check, done, makeCompany, makeSuperadmin, mongoose } = S;
const fs = require("fs");
const EventEmitter = require("events");
const User = require("../../models/userModel");
const ApiLog = require("../../models/ApiLog");
const apiLogger = require("../../middlewares/apiLogger");
const ctrl = require("../../controllers/agentStatusController");

const call = async (handler, user, params = {}, body = {}, query = {}) => {
  const out = { code: 200, body: null };
  const res = { status(c) { out.code = c; return this; }, json(b) { out.body = b; return this; } };
  await handler({ user, params, body, query }, res);
  return out;
};

// Run the apiLogger middleware for a URL, emit finish, wait, count ApiLog rows for it.
const loggedCount = async (url) => {
  const req = { originalUrl: url, url, method: "POST", body: {}, query: {}, headers: {}, user: null };
  const res = new EventEmitter();
  res.statusCode = 200;
  apiLogger(req, res, () => {});
  res.emit("finish");
  await new Promise((r) => setTimeout(r, 300));
  return ApiLog.countDocuments({ url });
};

(async () => {
  await connect("as_http");
  const X = await makeCompany({ withAgent: true });
  const SA = await makeSuperadmin();
  const agent = X.agent, admin = X.admin, sa = SA;
  const offlineAgent = await User.create({ firstname: "Off", lastname: "Line", email: "off-http@test.local", password: "x", role: "user", createdByWhichCompanyAdmin: admin._id });
  let r;

  const routes = require("../../routes/agentStatusRoutes").stack.map((l) => `${Object.keys(l.route.methods)[0]} ${l.route.path}`);
  check("routes", ["post /heartbeat", "get /company", "put /me", "put /user/:userId"].every((x) => routes.includes(x)));
  check("mounted", fs.readFileSync(require.resolve("../../index.js"), "utf8").includes('app.use("/api/agent-status", checkForAuthentication(), agentStatusRoutes)'));
  check("heartbeat fresh -> 200 available", (await call(ctrl.heartbeat, agent, {}, { onCall: false, fresh: true })).body.data.status === "available");
  check("superadmin heartbeat -> 403", (await call(ctrl.heartbeat, sa, {}, { onCall: false })).code === 403);
  check("me invalid -> 400", (r = await call(ctrl.setMyStatus, agent, {}, { status: "nope" })).code === 400 && r.body.message === "Invalid status");
  check("user offline -> 409", (r = await call(ctrl.setUserStatus, admin, { userId: offlineAgent._id }, { status: "break" })).code === 409 && r.body.message === "Agent is offline");
  check("company list -> 200 array", Array.isArray((await call(ctrl.listCompany, admin, {}, {})).body.data));

  check("heartbeat not logged", await loggedCount("/api/agent-status/heartbeat") === 0);
  check("company not logged", await loggedCount("/api/agent-status/company?companyAdminId=1") === 0);
  check("me is logged", await loggedCount("/api/agent-status/me") === 1);

  done();
})().catch((e) => { console.error(e); process.exit(1); });
