// HTTP layer: release-preview / release / keep handlers, My Numbers + alerts data.
// Run: node tests/number-release/api.test.js
const S = require("./_setup");
const { connect, check, done, stubs, makeCompany, makePurchasedNumber, makePbxNumber, mongoose } = S;
const NumberRenewal = require("../../models/NumberRenewal");
const renewal = require("../../services/numberRenewalService");
process.env.AWS_LAMBDA_FUNCTION_NAME = "test";
const ctrl = require("../../controllers/didlogicController");

const DL = "48000000001";
const NDL = "971500000001";
const DL_PAID = new Date("2026-12-13T00:00:00Z");

const call = async (handler, user, params = {}) => {
  const out = { code: 200, body: null };
  const res = { status(c) { out.code = c; return this; }, json(b) { out.body = b; return this; } };
  await handler({ user, params, query: {} }, res);
  return out;
};

(async () => {
  await connect("nr_api");
  stubs.reset();
  stubs.paidUntil = new Map([[DL, DL_PAID]]);
  stubs.masterDids = [{ number: DL, commitment_months: null }];
  stubs.releaseResult = { dids: [{ number: DL }] };

  const co = await makeCompany();
  await makePurchasedNumber(co.admin, DL);
  await makePbxNumber(co.admin, NDL);
  await renewal.runCompanyRenewals(co.admin._id, { now: new Date() });

  // routes
  const routes = require("../../routes/didlogicRoutes").stack.map((l) => `${Object.keys(l.route.methods)[0]} ${l.route.path}`);
  check("routes: preview/release/keep present", ["get /numbers/:number/release-preview", "post /numbers/:number/release", "post /numbers/:number/keep"].every((r) => routes.includes(r)));
  check("routes: old DELETE routes gone", !routes.some((r) => r.startsWith("delete")));

  // preview
  let r = await call(ctrl.getReleasePreview, co.admin, { number: "+" + DL });
  check("preview 200 + shape", r.code === 200 && r.body.success === true && r.body.preview.number === DL && r.body.preview.immediate === false && !!r.body.preview.removeAt);
  r = await call(ctrl.getReleasePreview, co.admin, { number: "999" });
  check("preview unknown -> 404 fresh body", r.code === 404 && r.body.success === false && r.body.message === "Number not found in your account." && !("ok" in r.body));

  // release non-DIDLogic (agent resolves to admin)
  const agent = { _id: new mongoose.Types.ObjectId(), role: "user", createdByWhichCompanyAdmin: co.admin._id };
  r = await call(ctrl.requestNumberRelease, agent, { number: DL });
  check("release 200 shape", r.code === 200 && r.body.success === true && r.body.immediate === false && r.body.fee === null && !!r.body.removeAt);
  check("release message with date", /^\+48000000001 will be removed on \d{2} \w{3} 2026\.$/.test(r.body.message));
  r = await call(ctrl.requestNumberRelease, co.admin, { number: DL });
  check("second release -> 409", r.code === 409 && r.body.success === false && r.body.message === "This number is already being released.");
  r = await call(ctrl.requestNumberRelease, co.admin, { number: DL });
  check("refusal repeatable (shared constants not mutated)", r.code === 409 && r.body.success === false && r.body.message.length > 0);

  // my numbers
  r = await call(ctrl.getMyNumbers, co.admin);
  const mine = r.body.data.find((n) => String(n.number).replace(/\D/g, "") === DL);
  check("getMyNumbers renewal.releasing true", mine?.renewal?.releasing === true && mine.renewal.waitingRemoval === false && mine.renewal.releaseFeeAmount === 0);
  check("summary.upcoming excludes releasing", !r.body.renewalSummary.upcoming.some((u) => String(u.number).replace(/\D/g, "") === DL));
  const other = r.body.data.find((n) => String(n.number).replace(/\D/g, "") === NDL);
  check("other number not releasing", other?.renewal?.releasing === false);

  // alerts
  await NumberRenewal.updateOne({ companyAdminId: co.admin._id, number: DL }, { $set: { nextRenewalAt: new Date(Date.now() + 3600e3) } });
  r = await call(ctrl.getRenewalAlerts, co.admin);
  check("alerts upcoming excludes releasing", !r.body.upcoming.some((u) => u.number === DL));
  await NumberRenewal.updateOne({ companyAdminId: co.admin._id, number: DL }, { $set: { releaseRequestedAt: null } });
  r = await call(ctrl.getRenewalAlerts, co.admin);
  check("alerts upcoming includes it when not releasing", r.body.upcoming.some((u) => u.number === DL));
  await NumberRenewal.updateOne({ companyAdminId: co.admin._id, number: DL }, { $set: { releaseRequestedAt: new Date() } });

  // keep
  r = await call(ctrl.keepNumberRelease, co.admin, { number: DL });
  check("keep 200 shape", r.code === 200 && r.body.success === true && r.body.refunded === 0 && r.body.message === "+48000000001 will renew as normal.");
  r = await call(ctrl.keepNumberRelease, co.admin, { number: DL });
  check("keep again -> 409", r.code === 409 && r.body.success === false);

  // immediate: waiting_removal state is surfaced
  await NumberRenewal.updateOne({ companyAdminId: co.admin._id, number: NDL }, { $set: { status: "waiting_removal" } });
  r = await call(ctrl.getMyNumbers, co.admin);
  const wr = r.body.data.find((n) => String(n.number).replace(/\D/g, "") === NDL);
  check("waiting_removal not skipped", wr?.renewal?.status === "waiting_removal" && wr.renewal.waitingRemoval === true);

  // pre-call check: a number waiting for removal has no "Pay it" (Pay now would be refused)
  const billing = require("../../controllers/liveBillingController");
  const preCall = async (num) => {
    const out = { body: null };
    await billing.preCallCheck({ user: co.admin, body: { destination: "4420700000000", selectedDIDNumber: `+${num}` } },
      { status() { return this; }, json(b) { out.body = b; return this; } });
    return out.body;
  };
  let pc = await preCall(NDL);
  check("pre-call: waiting_removal → blocked, waiting-for-admin text",
    pc.canCall === false && pc.reason === "number_stopped" && pc.message === `Calls from +${NDL} are blocked: this number is waiting to be removed by the admin.`);
  await NumberRenewal.updateOne({ companyAdminId: co.admin._id, number: DL }, { $set: { status: "stopped", stoppedAt: new Date(), releaseRequestedAt: null } });
  pc = await preCall(DL);
  check("pre-call: stopped → Pay it on My Numbers", pc.canCall === false && /Pay it on My Numbers/.test(pc.message));

  // stopped number being released: no Pay now in the My Numbers summary or the header alerts
  r = await call(ctrl.getMyNumbers, co.admin);
  const stoppedIn = (list) => list.some((x) => String(x.number).replace(/\D/g, "") === DL);
  check("stopped (not releasing) listed in summary.stopped", stoppedIn(r.body.renewalSummary.stopped));
  r = await call(ctrl.getRenewalAlerts, co.admin);
  check("stopped (not releasing) listed in alerts.stopped", stoppedIn(r.body.stopped));
  await NumberRenewal.updateOne({ companyAdminId: co.admin._id, number: DL }, { $set: { releaseRequestedAt: new Date() } });
  r = await call(ctrl.getMyNumbers, co.admin);
  check("stopped + releasing excluded from summary.stopped", !stoppedIn(r.body.renewalSummary.stopped));
  r = await call(ctrl.getRenewalAlerts, co.admin);
  check("stopped + releasing excluded from alerts.stopped", !stoppedIn(r.body.stopped));

  // immediate release messages
  const co2 = await makeCompany();
  stubs.paidUntil = new Map();
  await makePbxNumber(co2.admin, "971500000002");
  await renewal.runCompanyRenewals(co2.admin._id, { now: new Date() });
  await NumberRenewal.updateOne({ companyAdminId: co2.admin._id, number: "971500000002" }, { $set: { nextRenewalAt: new Date(Date.now() - 1000) } });
  r = await call(ctrl.requestNumberRelease, co2.admin, { number: "971500000002" });
  check("immediate non-DIDLogic message", r.code === 200 && r.body.immediate === true && r.body.removeAt === null && r.body.message === "Calls from +971500000002 are blocked. Our team will remove it.");

  // exception -> 500
  r = await call(ctrl.requestNumberRelease, null, { number: DL });
  check("exception -> 500", r.code === 500 && r.body.success === false);
  done();
})().catch((e) => { console.error(e); process.exit(1); });
