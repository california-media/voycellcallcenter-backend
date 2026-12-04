// Power dialer pause helper + pause-safe nextContact.
// Run: node tests/agent-status/powerdialer.test.js
const S = require("../number-release/_setup");
const { connect, check, done, mongoose } = S;
const PowerDialerSession = require("../../models/PowerDialerSession");
const PowerDialerContact = require("../../models/PowerDialerContact");
const PowerDialerCampaign = require("../../models/PowerDialerCampaign");
const PowerDialerList = require("../../models/PowerDialerList");
const ctrl = require("../../controllers/powerDialerSessionController");
const { nextContact, pauseActiveSessionForAgent } = ctrl;

const call = async (handler, user, params = {}, body = {}) => {
  const out = { code: 200, body: null };
  const res = { status(c) { out.code = c; return this; }, json(b) { out.body = b; return this; } };
  await handler({ user, params, body, query: {} }, res);
  return out;
};
const oid = () => new mongoose.Types.ObjectId();

(async () => {
  await connect("as_powerdialer");
  const company = oid();
  const A = { _id: oid(), role: "user", createdByWhichCompanyAdmin: company };
  const B = { _id: oid(), role: "user", createdByWhichCompanyAdmin: company };
  const nobody = { _id: oid() };

  const list = await PowerDialerList.create({ company_id: company, name: "L" });
  const [c1, c2, c3] = await PowerDialerContact.create([1, 2, 3].map((n) => ({ list_id: list._id, company_id: company, phone: "50000" + n, order: n })));
  const camp = await PowerDialerCampaign.create({ company_id: company, list_id: list._id, name: "C" });
  const mk = (agent, contact) => PowerDialerSession.create({ campaign_id: camp._id, agent_id: agent._id, company_id: company, current_contact_id: contact._id, status: "active" });
  const s = await mk(A, c1);
  const sB = await mk(B, c1);

  check("pause helper pauses only A's active session", (await pauseActiveSessionForAgent(A._id)).status === "paused"
    && (await PowerDialerSession.findById(sB._id)).status === "active");
  check("pause helper returns null when none", (await pauseActiveSessionForAgent(nobody._id)) === null);

  let r = await call(nextContact, A, { id: s._id }, { disposition: "Interested", contact_status: "called" });
  check("paused next saves and advances without dialing", r.code === 200 && r.body.data.paused === true
    && String(r.body.data.contact._id) === String(c2._id)
    && (await PowerDialerContact.findById(c1._id)).disposition === "Interested"
    && (await PowerDialerSession.findById(s._id)).status === "paused");

  // active session
  const r2 = await call(nextContact, B, { id: sB._id }, { disposition: "X", contact_status: "called" });
  check("active next returns paused:false", r2.code === 200 && r2.body.data.paused === false && r2.body.data.done === false
    && (await PowerDialerSession.findById(sB._id)).status === "active");

  // paused at last contact -> done
  await PowerDialerSession.findByIdAndUpdate(s._id, { current_contact_id: c3._id, status: "paused" });
  const r3 = await call(nextContact, A, { id: s._id }, { disposition: "Y", contact_status: "called" });
  check("paused next on last contact completes", r3.body.data.done === true && r3.body.data.paused === true
    && (await PowerDialerSession.findById(s._id)).status === "completed");

  // stopped session still 404
  const r4 = await call(nextContact, A, { id: s._id }, {});
  check("completed session -> 404", r4.code === 404);

  await done();
})().catch((e) => { console.error(e); process.exit(1); });
