// Shared helpers for the number-release tests. Standalone node scripts, no test runner.
// Uses the throwaway mongod on 127.0.0.1:27998 only; never loads .env.
// Everything up to the first backend require must stay first: it keeps the real .env, real
// secrets and the network away from every module the tests load.

// ── 1. .env never loads (backend modules call require("dotenv").config() at load) ──
const dotenv = require("dotenv");
dotenv.config = () => ({ parsed: {} });
dotenv.configDotenv = dotenv.config;

// ── 2. No real secrets: drop anything secret-looking from the shell env, then fakes only ──
for (const k of Object.keys(process.env)) {
  if (/(SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|ACCESS_KEY|PRIVATE_KEY|CREDENTIAL|MONGO|DATABASE_URL|_ARN$)/i.test(k) ||
      /^(AWS_|MAIL_|SMTP_|STRIPE_|DIDLOGIC_)/i.test(k)) {
    delete process.env[k];
  }
}
process.env.DIDLOGIC_API_TOKEN = "invalid-test-token";
process.env.STRIPE_SECRET_KEY = "sk_test_dummy";
delete process.env.AWS_LAMBDA_FUNCTION_NAME;

// ── 3. Hard outbound-network guard: any TCP/TLS connection or DNS lookup to a host other
// than this machine throws (and is logged), whatever stub a test forgot ──
const net = require("net");
const tls = require("tls");
const dns = require("dns");
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const blockedHosts = [];

// Host of a net/tls connect call: (options[, cb]), (port[, host][, cb]), (path[, cb]), or
// net's internal normalized [options, cb] array. null = a local socket path.
function hostOf(args) {
  let a = args[0];
  if (Array.isArray(a)) a = a[0];
  if (a && typeof a === "object") return a.path ? null : a.host || a.hostname || "localhost";
  if (typeof a === "string" && !/^\d+$/.test(a)) return null; // unix socket / pipe path
  return typeof args[1] === "string" ? args[1] : "localhost";
}

function refuse(kind, host) {
  blockedHosts.push(host);
  console.error(`[test network guard] BLOCKED ${kind} to ${host}`);
  throw new Error(`Test network guard: outbound ${kind} to ${host} is not allowed`);
}

const guardConnect = (kind, orig) => function (...args) {
  const host = hostOf(args);
  if (host !== null && !LOCAL_HOSTS.has(String(host).toLowerCase())) refuse(kind, host);
  return orig.apply(this, args);
};
// Socket.prototype.connect is what every TCP connection goes through (http's agent keeps its
// own reference to net.createConnection, so patching that alone would not be enough)
net.Socket.prototype.connect = guardConnect("connection", net.Socket.prototype.connect);
net.connect = guardConnect("connection", net.connect);
net.createConnection = guardConnect("connection", net.createConnection);
tls.connect = guardConnect("TLS connection", tls.connect);

const guardLookup = (orig) => function (hostname, ...rest) {
  if (!LOCAL_HOSTS.has(String(hostname).toLowerCase())) refuse("DNS lookup", hostname);
  return orig.call(this, hostname, ...rest);
};
dns.lookup = guardLookup(dns.lookup);
dns.promises.lookup = guardLookup(dns.promises.lookup);

const mongoose = require("mongoose");
const User = require("../../models/userModel");
const DIDAssignment = require("../../models/DIDAssignment");

const failures = [];
let passed = 0;

function check(name, cond) {
  if (cond) { passed++; console.log(`  ok   ${name}`); }
  else { failures.push(name); console.log(`  FAIL ${name}`); }
}

function done() {
  // Code that swallowed a blocked connection (e.g. a caught request error) still fails the run
  check("no outbound network attempts", blockedHosts.length === 0);
  if (failures.length) {
    console.log(`\n${failures.length} FAILED:\n - ${failures.join("\n - ")}`);
    process.exitCode = 1;
    return process.exit(1);
  }
  console.log(`\nALL PASSED (${passed})`);
  process.exit(0);
}

async function connect(dbName) {
  await mongoose.connect(`mongodb://127.0.0.1:27998/${dbName}`);
  await mongoose.connection.dropDatabase();
}

// ── Stubs (patch module exports; callers must access them via the module object) ──
const stubs = {
  paidUntil: new Map(),
  masterDids: [],
  releaseCalls: [],
  releaseResult: { dids: [] },
  charges: [],
  cardResult: { paid: true, method: "card", invoiceId: "in_test" },
  emails: [],
  reset() {
    this.paidUntil = new Map();
    this.masterDids = [];
    this.releaseCalls = [];
    this.releaseResult = { dids: [] };
    this.charges = [];
    this.cardResult = { paid: true, method: "card", invoiceId: "in_test" };
    this.emails = [];
  },
};

const didlogic = require("../../services/didlogicService");
// Fake settings only (the module's own calls use the test DB, whose token comes from the fake env)
didlogic.getSettings = async () => ({ key: "global", apiToken: "invalid-test-token" });
didlogic.getPaidUntilDates = async () => stubs.paidUntil;
didlogic.getMasterDIDs = async () => ({ dids: stubs.masterDids });
didlogic.releaseNumbers = async (nums) => {
  stubs.releaseCalls.push(nums);
  if (stubs.releaseResult instanceof Error) throw stubs.releaseResult;
  return stubs.releaseResult;
};

const credits = require("../../controllers/creditsController");
credits.chargeCreditsOrCard = async (userId, amount, description, opts) => {
  stubs.charges.push({ userId, amount, description, opts });
  const u = await User.findOneAndUpdate(
    { _id: userId, creditBalance: { $gte: amount } },
    { $inc: { creditBalance: -amount } },
    { new: true }
  );
  if (u) return { paid: true, method: "credits" };
  return stubs.cardResult;
};

const emailUtils = require("../../utils/emailUtils");
emailUtils.sendAdminBroadcastEmail = async (args) => { stubs.emails.push(args); return {}; };

// ── Factories ──
let seq = 0;
const uniq = () => `${Date.now()}${++seq}`;

async function makeCompany({ withAgent = false, creditBalance = 0, companyName = "Acme Co" } = {}) {
  const u = uniq();
  const admin = await User.create({
    firstname: "Co", lastname: "Admin", email: `admin${u}@test.local`, password: "x",
    role: "companyAdmin", creditBalance, userInfo: { companyName },
  });
  let agent = null;
  if (withAgent) {
    agent = await User.create({
      firstname: "Ag", lastname: "Ent", email: `agent${u}@test.local`, password: "x",
      role: "user", createdByWhichCompanyAdmin: admin._id,
    });
  }
  return { admin, agent };
}

async function makeSuperadmin() {
  return User.create({ firstname: "Su", lastname: "Per", email: `sa${uniq()}@test.local`, password: "x", role: "superadmin" });
}

async function makePurchasedNumber(admin, number, { monthlyPrice = 4, assignedAt = new Date(), agentId = null } = {}) {
  return DIDAssignment.create({
    number, status: "assigned", companyAdminId: admin._id, ourMonthlyPrice: monthlyPrice,
    assignedAt, assignedAgentId: agentId,
  });
}

async function makePbxNumber(user, number, { monthlyPrice = 4 } = {}) {
  await User.updateOne(
    { _id: user._id },
    { $push: { assignedExtensions: { PBX_TELEPHONE: number, monthlyPrice } } }
  );
}

module.exports = { connect, check, done, stubs, makeCompany, makeSuperadmin, makePurchasedNumber, makePbxNumber, mongoose, blockedHosts };
