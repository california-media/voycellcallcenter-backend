/**
 * Remove long marketing description nodes (P002, SV002) from
 * "Voycell Lead Enquiry Automation" and wire lists directly to CTAs.
 *
 * Run: node voycellcallcenter-backend/scripts/fix-lead-enquiry-descriptions.js
 */
require("dotenv").config({ path: require("path").join(__dirname, "../.env") });
const mongoose = require("mongoose");

const FLOW_ID = "6a3e2e9b1e2e1511fee8476c";

async function main() {
  await mongoose.connect(process.env.MONGO_URL);
  const WabaFlow = require("../models/WabaFlow.js");

  const flow = await WabaFlow.findById(FLOW_ID);
  if (!flow) { console.error("Flow not found"); process.exit(1); }
  console.log(`Found flow: "${flow.name}"`);

  // ── Remove description nodes ─────────────────────────────────────────────────
  const removeIds = new Set(["P002", "SV002"]);
  flow.nodes = flow.nodes.filter(n => !removeIds.has(n.id));

  // ── Fix edges ────────────────────────────────────────────────────────────────
  // Remove all edges FROM or TO P002/SV002
  flow.edges = flow.edges.filter(e => !removeIds.has(e.source) && !removeIds.has(e.target));

  // P001 was sending everything to P002 → now send to P_CTA
  // SV001 was sending everything to SV002 → now send to SV_CTA
  flow.edges = flow.edges.map(e => {
    if (e.source === "P001")  return { ...e._doc || e, target: "P_CTA" };
    if (e.source === "SV001") return { ...e._doc || e, target: "SV_CTA" };
    return e;
  });

  flow.markModified("nodes");
  flow.markModified("edges");
  await flow.save();

  console.log("✅ Done.");
  console.log("  Removed: P002 (product description), SV002 (service description)");
  console.log("  P001 → [all products] → P_CTA  (was P002)");
  console.log("  SV001 → [all services] → SV_CTA (was SV002)");

  await mongoose.disconnect();
}

main().catch(e => { console.error(e); process.exit(1); });
