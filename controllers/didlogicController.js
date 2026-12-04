const did = require("../services/didlogicService");
const DIDLogicSettings = require("../models/DIDLogicSettings");
const DIDAssignment = require("../models/DIDAssignment");
const DIDTransaction = require("../models/DIDTransaction");
const User = require("../models/userModel");
const { getCompanyNumbers } = require("../services/companyNumbers");
const { getRenewalsForCompany, renewNow } = require("../services/numberRenewalService");
const release = require("../services/numberReleaseService");
const { getCountryCode, getFlagEmoji, getKYCRequirements, deriveNumberType, DOCUMENT_LABELS, COUNTRY_NAME_TO_CODE } = require("../utils/didCountryData");

function applyMargin(basePrice, marginPercent) {
  return parseFloat((basePrice * (1 + marginPercent / 100)).toFixed(4));
}

async function getMargins() {
  const settings = await DIDLogicSettings.findOne({ key: "global" }).lean();
  return {
    numberMargin: settings?.numberMarginPercent ?? 0,
    callMargin: settings?.callMarginPercent ?? 0,
  };
}

async function resolveCompanyAdminId(req) {
  if (req.user.role === "user" && req.user.createdByWhichCompanyAdmin) {
    return req.user.createdByWhichCompanyAdmin;
  }
  return req.user._id;
}

// ── GET /didlogic/numbers/countries ──────────────────────────────────────────
// Returns ALL countries from DIDLogic API, merged with local available inventory
const getAvailableCountries = async (req, res) => {
  try {
    // 1. Fetch all locally available numbers to get count/price per country
    const localNumbers = await DIDAssignment.find({ status: "available" }).lean();
    const localCountryMap = {};
    for (const n of localNumbers) {
      const key = n.countryName || "Unknown";
      if (!localCountryMap[key]) {
        localCountryMap[key] = { types: new Set(), count: 0, lowestPrice: Infinity };
      }
      localCountryMap[key].types.add(n.numberType || deriveNumberType(n.area));
      localCountryMap[key].count += 1;
      if ((n.ourMonthlyPrice || 0) < localCountryMap[key].lowestPrice) {
        localCountryMap[key].lowestPrice = n.ourMonthlyPrice || 0;
      }
    }

    // 2. Try to fetch all countries from DIDLogic API
    let apiCountries = [];
    try {
      const apiRes = await did.getAllCountries();
      // DIDLogic v2 response may be { data: [...] } or { countries: [...] } or array directly
      const raw = apiRes?.data || apiRes?.countries || (Array.isArray(apiRes) ? apiRes : []);
      apiCountries = raw;
    } catch (apiErr) {
      console.warn("DIDLogic API countries fetch failed, using local DB only:", apiErr.message);
    }

    // 3. Build merged country map — start with API countries
    const countryMap = {};

    for (const c of apiCountries) {
      // DIDLogic may return country/country_name/name fields
      const name = c.country || c.country_name || c.name || "";
      if (!name) continue;
      const code = c.country_code || c.code || getCountryCode(name) || null;
      const flag = code ? getFlagEmoji(code) : "🌐";
      const local = localCountryMap[name] || null;
      countryMap[name] = {
        countryName: name,
        countryCode: code,
        flag,
        types: local ? Array.from(local.types) : [],
        count: local ? local.count : 0,
        lowestPrice: local && local.lowestPrice !== Infinity ? local.lowestPrice : 0,
        hasLocalInventory: !!local,
      };
    }

    // 4. Also include any locally-tracked countries not in API response
    for (const [name, local] of Object.entries(localCountryMap)) {
      if (!countryMap[name]) {
        const code = getCountryCode(name);
        countryMap[name] = {
          countryName: name,
          countryCode: code,
          flag: getFlagEmoji(code),
          types: Array.from(local.types),
          count: local.count,
          lowestPrice: local.lowestPrice !== Infinity ? local.lowestPrice : 0,
          hasLocalInventory: true,
        };
      }
    }

    // 5. If API returned nothing and local is also empty, fall back to known country list
    if (Object.keys(countryMap).length === 0) {
      for (const [name, code] of Object.entries(COUNTRY_NAME_TO_CODE)) {
        countryMap[name] = {
          countryName: name,
          countryCode: code,
          flag: getFlagEmoji(code),
          types: [],
          count: 0,
          lowestPrice: 0,
          hasLocalInventory: false,
        };
      }
    }

    const countries = Object.values(countryMap).sort((a, b) => a.countryName.localeCompare(b.countryName));

    res.json({ success: true, data: countries });
  } catch (err) {
    console.error("getAvailableCountries error:", err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── GET /didlogic/numbers/browse?country=Finland&numberType=local ─────────────
const browseNumbers = async (req, res) => {
  try {
    const { country, numberType, search, page = 1, limit = 50 } = req.query;
    const skip = (parseInt(page) - 1) * parseInt(limit);

    const filter = { status: "available" };
    if (country) filter.countryName = country;
    if (numberType) filter.numberType = numberType;
    if (search) filter.number = { $regex: search, $options: "i" };

    const [numbers, total] = await Promise.all([
      DIDAssignment.find(filter).sort({ number: 1 }).skip(skip).limit(parseInt(limit)).lean(),
      DIDAssignment.countDocuments(filter),
    ]);

    // Attach KYC requirement info
    const kyc = country ? getKYCRequirements(country) : { required: false };

    res.json({ success: true, data: numbers, total, kyc });
  } catch (err) {
    console.error("browseNumbers error:", err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── GET /didlogic/numbers/kyc-requirements?country=Finland ───────────────────
const getKYCInfo = async (req, res) => {
  try {
    const { country } = req.query;
    if (!country) return res.status(400).json({ success: false, message: "country is required" });

    const requirements = getKYCRequirements(country);
    const docLabels = {};
    (requirements.documents || []).forEach((d) => { docLabels[d] = DOCUMENT_LABELS[d] || d; });

    res.json({ success: true, data: { ...requirements, documentLabels: docLabels } });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── POST /didlogic/numbers/buy ────────────────────────────────────────────────
const buyNumber = async (req, res) => {
  try {
    const { number } = req.body;
    if (!number) return res.status(400).json({ success: false, message: "number is required" });

    const companyAdminId = await resolveCompanyAdminId(req);

    const assignment = await DIDAssignment.findOne({ number, status: "available" });
    if (!assignment) {
      return res.status(404).json({ success: false, message: "Number is not available or already assigned." });
    }

    const user = await User.findById(companyAdminId).select("creditBalance");
    if (!user) return res.status(404).json({ success: false, message: "User not found" });

    const price = assignment.ourMonthlyPrice;
    if ((user.creditBalance || 0) < price) {
      return res.status(402).json({
        success: false,
        message: `Insufficient credits. You need $${price.toFixed(2)} but have $${(user.creditBalance || 0).toFixed(2)}.`,
      });
    }

    // Deduct credits and assign
    await User.findByIdAndUpdate(companyAdminId, { $inc: { creditBalance: -price } });
    await DIDAssignment.findByIdAndUpdate(assignment._id, {
      status: "assigned",
      companyAdminId,
      assignedAt: new Date(),
    });

    // Record DID transaction for billing history
    await DIDTransaction.create({
      userId: companyAdminId,
      type: "number_purchase",
      amount: price,
      description: `Number purchase: +${number}`,
      number,
      countryName: assignment.countryName || "",
      didAssignmentId: assignment._id,
      status: "completed",
    });

    await require("../services/numberRenewalService").refreshCompanyRenewals(companyAdminId);

    const updated = await User.findById(companyAdminId).select("creditBalance");

    res.json({
      success: true,
      message: `Number +${number} assigned to your account.`,
      creditBalance: updated.creditBalance,
      number,
      ourPrice: price,
    });
  } catch (err) {
    console.error("buyNumber error:", err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── PATCH /didlogic/numbers/default-caller ────────────────────────────────────
// Company admin (or agent for their own session) sets the preferred outbound DID.
// Body: { number } — pass null to clear (fall back to extension telephone).
const setDefaultCallerDID = async (req, res) => {
  try {
    const userId = req.user._id;
    const { number } = req.body;

    if (number) {
      const companyAdminId = await resolveCompanyAdminId(req);
      const valid = await DIDAssignment.findOne({ companyAdminId, number, status: "assigned" }).lean();
      if (!valid) return res.status(400).json({ success: false, message: "Number not in your account." });
    }

    await User.findByIdAndUpdate(userId, { defaultCallerDID: number || null });
    res.json({ success: true, defaultCallerDID: number || null });
  } catch (err) {
    console.error("setDefaultCallerDID error:", err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── GET /didlogic/numbers/calling-numbers ─────────────────────────────────────
// Returns all DID numbers the current user (companyAdmin or agent) can call from.
// Agents inherit all numbers owned by their company admin.
const getCallingNumbers = async (req, res) => {
  try {
    const companyAdminId = await resolveCompanyAdminId(req);
    const numbers = await DIDAssignment.find({ companyAdminId, status: "assigned" })
      .select("number countryName area numberType")
      .sort({ assignedAt: -1 })
      .lean();
    res.json({ success: true, data: numbers });
  } catch (err) {
    console.error("getCallingNumbers error:", err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── GET /didlogic/numbers/renewal-alerts ──────────────────────────────────────
// Light read for the one-line header warning (every page): renewals due within 5 days
// and stopped (unpaid) numbers. Reads stored renewal records only — no syncing, no DIDLogic.
// One key per warning: the renewal date for "renews soon", the stop time for "stopped".
const renewalAlertKey = (r) =>
  r.status === "stopped"
    ? `stopped:${new Date(r.stoppedAt || 0).toISOString()}`
    : `upcoming:${new Date(r.nextRenewalAt).toISOString()}`;

// ── POST /didlogic/numbers/renewal-alerts/dismiss  { number, key } ───────────
// ✕ on the header warning: hide THIS warning for good (until the next one).
const dismissRenewalAlert = async (req, res) => {
  try {
    const companyAdminId = await resolveCompanyAdminId(req);
    const { number, key } = req.body || {};
    if (!number || !key) return res.status(400).json({ success: false, message: "number and key are required" });
    const NumberRenewal = require("../models/NumberRenewal");
    // "renewed:<date>" closes the green renewed banner; anything else the renewal warning
    const field = String(key).startsWith("renewed:") ? "renewedDismissedKey" : "alertDismissedKey";
    await NumberRenewal.updateOne(
      { companyAdminId, number: String(number).replace(/\D/g, "") },
      { $set: { [field]: String(key) } }
    );
    res.json({ success: true });
  } catch (err) {
    console.error("dismissRenewalAlert error:", err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};

const getRenewalAlerts = async (req, res) => {
  try {
    const companyAdminId = await resolveCompanyAdminId(req);
    const NumberRenewal = require("../models/NumberRenewal");
    const recs = await NumberRenewal.find({ companyAdminId, status: { $in: ["active", "stopped"] } })
      .select("number status nextRenewalAt stoppedAt alertDismissedKey releaseRequestedAt").lean();
    if (!recs.length) return res.json({ success: true, stopped: [], upcoming: [] });

    const me = await User.findById(companyAdminId).select("isTestAccount").lean();
    const priceByNum = new Map(
      (await getCompanyNumbers(companyAdminId)).map((n) => [String(n.number).replace(/\D/g, ""), Number(n.ourMonthlyPrice) || 0])
    );
    const soon = Date.now() + 5 * 24 * 60 * 60 * 1000;
    // A dismissed warning stays hidden; the next one (new renewal date / new stop) has a new key
    const notDismissed = (r) => r.alertDismissedKey !== renewalAlertKey(r);
    // A stopped number being released is being removed: no "Pay now" warning for it
    const stopped = recs.filter((r) => r.status === "stopped" && !r.releaseRequestedAt && priceByNum.has(r.number) && notDismissed(r))
      .map((r) => ({ number: r.number, amount: priceByNum.get(r.number), stoppedAt: r.stoppedAt, key: renewalAlertKey(r) }));
    const upcoming = me?.isTestAccount ? [] : recs
      .filter((r) => r.status === "active" && !r.releaseRequestedAt && priceByNum.has(r.number) && new Date(r.nextRenewalAt).getTime() <= soon && notDismissed(r))
      .sort((a, b) => new Date(a.nextRenewalAt) - new Date(b.nextRenewalAt))
      .map((r) => ({ number: r.number, amount: priceByNum.get(r.number), nextRenewalAt: r.nextRenewalAt, key: renewalAlertKey(r) }));
    res.json({ success: true, stopped, upcoming });
  } catch (err) {
    console.error("getRenewalAlerts error:", err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── GET /didlogic/numbers/my ──────────────────────────────────────────────────
const getMyNumbers = async (req, res) => {
  try {
    const companyAdminId = await resolveCompanyAdminId(req);
    const { page = 1, limit = 20 } = req.query;
    const pageNum = parseInt(page);
    const limitNum = parseInt(limit);

    // Numbers bought in the app + numbers the superadmin added as PBX extensions
    const all = await getCompanyNumbers(companyAdminId);

    // Monthly renewal info per number (next date, stopped, …)
    try {
      const renewals = await getRenewalsForCompany(companyAdminId, all);
      for (const n of all) {
        const r = renewals.get(String(n.number).replace(/\D/g, ""));
        if (!r || r.status === "released") continue;
        n.renewal = {
          nextRenewalAt: r.nextRenewalAt,
          status:        r.status,          // active | stopped | waiting_removal
          stoppedAt:     r.stoppedAt,
          lastError:     r.lastError || "",
          releasing:     !!r.releaseRequestedAt && ["active", "stopped"].includes(r.status),
          waitingRemoval: r.status === "waiting_removal",
          releaseFeeAmount: Number(r.releaseFeeAmount) || 0,
          lastRenewedAt: r.lastRenewedAt,
          lastChargeAmount: r.lastChargeAmount || 0,
          lastChargeMethod: r.lastChargeMethod || "", // card | credits | test_account | free
          alertKey:      renewalAlertKey(r),
          alertDismissed: r.alertDismissedKey === renewalAlertKey(r), // closed with ✕
          renewedKey:    r.lastRenewedAt ? `renewed:${new Date(r.lastRenewedAt).toISOString()}` : "",
          renewedDismissed: !!r.lastRenewedAt && r.renewedDismissedKey === `renewed:${new Date(r.lastRenewedAt).toISOString()}`,
        };
      }
    } catch (err) {
      console.error("getMyNumbers renewal info error:", err.message); // page still loads without it
    }
    const me = await User.findById(companyAdminId).select("isTestAccount").lean();

    const total = all.length;
    const numbers = all.slice((pageNum - 1) * limitNum, pageNum * limitNum);

    // Summary across ALL numbers (not just this page) for the My Numbers banners
    const renewalSummary = {
      isTestAccount: !!me?.isTestAccount,
      // A stopped number being released is being removed: no "Pay now" for it
      stopped: all.filter((n) => n.renewal?.status === "stopped" && !n.renewal.releasing)
        .map((n) => ({ number: n.number, amount: Number(n.ourMonthlyPrice) || 0, stoppedAt: n.renewal.stoppedAt, lastError: n.renewal.lastError })),
      upcoming: all.filter((n) => n.renewal?.status === "active" && !n.renewal.releasing && !n.renewal.alertDismissed &&
          new Date(n.renewal.nextRenewalAt) - Date.now() <= 5 * 24 * 60 * 60 * 1000)
        .map((n) => ({ number: n.number, amount: Number(n.ourMonthlyPrice) || 0, nextRenewalAt: n.renewal.nextRenewalAt, key: n.renewal.alertKey })),
      // Paid renewals in the last 7 days (green "renewed" banner), until closed with ✕
      recentlyRenewed: all.filter((n) => n.renewal?.lastRenewedAt && !n.renewal.renewedDismissed &&
          ["card", "credits"].includes(n.renewal.lastChargeMethod) &&
          Date.now() - new Date(n.renewal.lastRenewedAt) <= 7 * 24 * 60 * 60 * 1000)
        .map((n) => ({
          number: n.number, amount: n.renewal.lastChargeAmount, method: n.renewal.lastChargeMethod,
          renewedAt: n.renewal.lastRenewedAt, nextRenewalAt: n.renewal.nextRenewalAt, key: n.renewal.renewedKey,
        })),
    };

    res.json({ success: true, data: numbers, total, renewalSummary });
  } catch (err) {
    console.error("getMyNumbers error:", err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── PUT /didlogic/numbers/my/:id/assign ──────────────────────────────────────
// Admin assigns a purchased number to one of their agents
const assignNumberToAgent = async (req, res) => {
  try {
    const companyAdminId = await resolveCompanyAdminId(req);
    const { agentId } = req.body;

    const record = await DIDAssignment.findOne({ _id: req.params.id, companyAdminId, status: "assigned" });
    if (!record) return res.status(404).json({ success: false, message: "Number not found in your account." });

    const prevAgentId = record.assignedAgentId;

    if (!agentId) {
      // Return number to admin pool — remove from previous agent's list
      await DIDAssignment.findByIdAndUpdate(record._id, { assignedAgentId: null, assignedAgentAt: null });
      if (prevAgentId) {
        await User.findByIdAndUpdate(prevAgentId, {
          $pull: { assignedCallerNumbers: record.number },
        });
      }
      return res.json({ success: true, message: "Number returned to your pool." });
    }

    // Verify the target user belongs to this company (agent or admin themselves)
    const isAssigningToAdmin = String(agentId) === String(companyAdminId);
    const agent = isAssigningToAdmin
      ? await User.findById(companyAdminId).select("firstname lastname email assignedCallerNumbers")
      : await User.findOne({
          _id: agentId,
          createdByWhichCompanyAdmin: companyAdminId,
          role: "user",
        }).select("firstname lastname email assignedCallerNumbers");
    if (!agent) return res.status(404).json({ success: false, message: "User not found." });

    // If number was previously assigned to a different agent, remove it from them
    if (prevAgentId && String(prevAgentId) !== String(agentId)) {
      await User.findByIdAndUpdate(prevAgentId, {
        $pull: { assignedCallerNumbers: record.number },
      });
    }

    await DIDAssignment.findByIdAndUpdate(record._id, {
      assignedAgentId: agentId,
      assignedAgentAt: new Date(),
    });

    // Add to new agent's list (avoid duplicates)
    await User.findByIdAndUpdate(agentId, {
      $addToSet: { assignedCallerNumbers: record.number },
    });

    res.json({
      success: true,
      message: `Number assigned to ${agent.firstname} ${agent.lastname}.`,
      agent: { _id: agent._id, firstname: agent.firstname, lastname: agent.lastname, email: agent.email },
    });
  } catch (err) {
    console.error("assignNumberToAgent error:", err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── GET /didlogic/numbers/agents ─────────────────────────────────────────────
// Returns agents belonging to this company admin (for the assign dropdown)
const getMyAgents = async (req, res) => {
  try {
    const companyAdminId = await resolveCompanyAdminId(req);
    const agents = await User.find({
      createdByWhichCompanyAdmin: companyAdminId,
      role: "user",
    })
      .select("firstname lastname email isVerified")
      .sort({ firstname: 1 })
      .lean();
    res.json({ success: true, data: agents });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── Number release (preview / request / keep) ───────────────────────────────
// Thin wrappers: the rules live in services/numberReleaseService.js.
// Never touch the service's refusal object (shared constants): build a fresh body.
const refuse = (res, r) => res.status(r.status).json({ success: false, message: r.message });

// ── GET /didlogic/numbers/:number/release-preview ────────────────────────────
const getReleasePreview = async (req, res) => {
  try {
    const companyAdminId = await resolveCompanyAdminId(req);
    const r = await release.getReleasePreview(companyAdminId, req.params.number);
    if (!r.ok) return refuse(res, r);
    res.json({ success: true, preview: r.preview });
  } catch (err) {
    console.error("getReleasePreview error:", err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── POST /didlogic/numbers/:number/release ───────────────────────────────────
const requestNumberRelease = async (req, res) => {
  try {
    const companyAdminId = await resolveCompanyAdminId(req);
    const r = await release.requestRelease(companyAdminId, req.params.number);
    if (!r.ok) return refuse(res, r);
    const num = String(req.params.number || "").replace(/\D/g, "");
    const message = !r.immediate
      ? `+${num} will be removed on ${release.fmtDate(r.removeAt)}.`
      : r.isDidlogic
        ? `+${num} has been removed.`
        : `Calls from +${num} are blocked. Our team will remove it.`;
    res.json({ success: true, message, immediate: r.immediate, removeAt: r.removeAt, fee: r.fee });
  } catch (err) {
    console.error("requestNumberRelease error:", err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── POST /didlogic/numbers/:number/keep ──────────────────────────────────────
const keepNumberRelease = async (req, res) => {
  try {
    const companyAdminId = await resolveCompanyAdminId(req);
    const r = await release.keepNumber(companyAdminId, req.params.number);
    if (!r.ok) return refuse(res, r);
    const num = String(req.params.number || "").replace(/\D/g, "");
    res.json({ success: true, message: `+${num} will renew as normal.`, refunded: r.refunded });
  } catch (err) {
    console.error("keepNumberRelease error:", err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── POST /didlogic/numbers/:number/renew-now ──────────────────────────────────
// "Pay now" for a number stopped because its monthly renewal wasn't paid.
// Credits first, else the saved card. Calls from the number work again once paid.
const renewNumberNow = async (req, res) => {
  try {
    const companyAdminId = await resolveCompanyAdminId(req);
    const r = await renewNow(companyAdminId, req.params.number);
    if (!r.ok) return res.status(r.status || 400).json({ success: false, message: r.message });
    const updated = await User.findById(companyAdminId).select("creditBalance").lean();
    res.json({
      success: true,
      message: r.amount > 0
        ? `Renewal paid: $${r.amount.toFixed(2)} by ${r.method === "card" ? "card" : "credits"}. The number is working again.`
        : "Number renewed.",
      method: r.method,
      amount: r.amount,
      creditBalance: updated?.creditBalance,
    });
  } catch (err) {
    console.error("renewNumberNow error:", err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── GET /didlogic/call-records ─────────────────────────────────────────────────
const getCallRecords = async (req, res) => {
  try {
    const companyAdminId = await resolveCompanyAdminId(req);
    const { from, to, page = 1, perPage = 100 } = req.query;
    const { callMargin } = await getMargins();

    const myNumbers = await DIDAssignment.find({ companyAdminId, status: "assigned" })
      .select("number").lean();
    const myNumberSet = new Set(myNumbers.map((n) => n.number));

    const result = await did.getCallRecords({ from, to, page, perPage });
    const calls = (result.calls || [])
      .filter((r) => myNumberSet.size === 0 || myNumberSet.has(r.from))
      .map((r) => ({
        ...r,
        ourCost: applyMargin(r.amount || 0, callMargin),
      }));

    res.json({ success: true, data: calls, pagination: result.pagination || {} });
  } catch (err) {
    console.error("getCallRecords error:", err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── GET /didlogic/transactions ────────────────────────────────────────────────
const getDIDTransactions = async (req, res) => {
  try {
    const companyAdminId = await resolveCompanyAdminId(req);
    const { type, page = 1, limit = 20 } = req.query;
    const skip = (parseInt(page) - 1) * parseInt(limit);

    const filter = { userId: companyAdminId };
    if (type) filter.type = type;

    const [transactions, total] = await Promise.all([
      DIDTransaction.find(filter).sort({ createdAt: -1 }).skip(skip).limit(parseInt(limit)).lean(),
      DIDTransaction.countDocuments(filter),
    ]);

    res.json({ success: true, data: transactions, total });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

module.exports = {
  setDefaultCallerDID,
  getCallingNumbers,
  getAvailableCountries,
  browseNumbers,
  getKYCInfo,
  buyNumber,
  getMyNumbers,
  getRenewalAlerts,
  dismissRenewalAlert,
  assignNumberToAgent,
  getMyAgents,
  getReleasePreview,
  requestNumberRelease,
  keepNumberRelease,
  renewNumberNow,
  getCallRecords,
  getDIDTransactions,
};
