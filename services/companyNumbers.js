const DIDAssignment = require("../models/DIDAssignment");
const User = require("../models/userModel");

const digitsOf = (n) => String(n || "").replace(/\D/g, "");

// All phone numbers a company owns, with the prices shown on My Numbers.
// 1. Numbers bought in the app (DIDAssignment) — superadmin prices on a matching
//    PBX extension override the purchase record's prices.
// 2. Numbers the superadmin added as PBX extensions (User.assignedExtensions) on the
//    company admin and their agents, skipping ones already listed above.
// Used by My Numbers and by the monthly renewal job, so both always agree on price.
async function getCompanyNumbers(companyAdminId) {
  const purchased = await DIDAssignment.find({ companyAdminId, status: "assigned" })
    .populate("assignedAgentId", "firstname lastname email")
    .sort({ assignedAt: -1 })
    .lean();

  const owners = await User.find({
    $or: [{ _id: companyAdminId }, { createdByWhichCompanyAdmin: companyAdminId }],
  })
    .select("firstname lastname email assignedExtensions PBXDetails.PBX_TELEPHONE PBXDetails.PBX_EXTENSION_NUMBER")
    .lean();

  // The company admin's entry wins over agents' copies (copies can hold old prices)
  const isAdminDoc = (o) => String(o._id) === String(companyAdminId);
  const extByNum = new Map();
  for (const o of [...owners.filter(isAdminDoc), ...owners.filter((o) => !isAdminDoc(o))]) {
    for (const e of o.assignedExtensions || []) {
      const k = digitsOf(e.PBX_TELEPHONE);
      if (k && !extByNum.has(k)) extByNum.set(k, e);
    }
  }
  for (const n of purchased) {
    n.source = "purchased";
    const ext = extByNum.get(digitsOf(n.number));
    if (ext && Number(ext.monthlyPrice) > 0) n.ourMonthlyPrice = Number(ext.monthlyPrice);
    n.perMinuteRate = ext && Number(ext.perMinuteRate) > 0 ? Number(ext.perMinuteRate) : 0;
    // When the number is also set up as a PBX extension, show its PBX type (Cloud / On-premise)
    if (ext) n.numberType = ext.pbxType === "local" ? "onpremise" : "cloud";
    if (!n.initialChargeAt && ext?.initialChargeAt) n.initialChargeAt = ext.initialChargeAt;
    // For now, activation charge mirrors the monthly charge when none is stored (display only)
    if (!Number(n.ourActivationPrice)) n.ourActivationPrice = Number(n.ourMonthlyPrice) || 0;
  }

  const seen = new Set(purchased.map((n) => digitsOf(n.number)));
  const pbxRows = [];
  for (const owner of owners) {
    const isAdmin = String(owner._id) === String(companyAdminId);
    const pbxTel = owner.PBXDetails?.PBX_TELEPHONE;
    const exts = [
      ...(pbxTel ? [{ PBX_TELEPHONE: pbxTel, channels: 1, isPrimary: true }] : []),
      ...(owner.assignedExtensions || []).filter((e) => e.enabled !== false),
    ];
    for (const ext of exts) {
      const num = digitsOf(ext.PBX_TELEPHONE);
      if (!num || seen.has(num)) continue;
      seen.add(num);
      pbxRows.push({
        _id: `pbx-${num}`,
        source: "pbx",
        number: num,
        countryName: "",
        area: "",
        numberType: ext.pbxType === "local" ? "onpremise" : "cloud", // PBX type, not DID number type
        channels: ext.channels || 1,
        // For now activation charge mirrors the monthly charge (display only)
        ourActivationPrice: Number(ext.monthlyPrice) || 0,
        ourMonthlyPrice: Number(ext.monthlyPrice) || 0,
        isPrimary: !!ext.isPrimary,
        extensionNumber: ext.extensionNumber || "",
        assignedDeviceId: ext.assignedDeviceId || null,
        pbxType: ext.pbxType || "cloud",
        pbxBaseUrl: ext.PBX_BASE_URL || null,
        monthlyPrice: Number(ext.monthlyPrice) || 0,
        perMinuteRate: Number(ext.perMinuteRate) || 0,
        assignedAgentId: isAdmin
          ? null
          : { _id: owner._id, firstname: owner.firstname, lastname: owner.lastname, email: owner.email },
        assignedAt: ext.addedAt || null, // date superadmin added the number
        initialChargeAt: ext.initialChargeAt || null, // activation + first month charged on add
      });
    }
  }

  return [...purchased, ...pbxRows];
}

module.exports = { getCompanyNumbers, digitsOf };
