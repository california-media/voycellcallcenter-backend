/**
 * Fix missing edges in "Voycell Lead Enquiry Automation":
 * - P001 → P_CTA (all 10 product rows)
 * - SV001 → SV_CTA (all 8 service rows)
 * - SP_CTA → MENU001 (Main Menu button)
 * - FA_ROUTER → MENU001 (faq_menu branch)
 *
 * Run: node voycellcallcenter-backend/scripts/fix-lead-enquiry-edges.js
 */
require("dotenv").config({ path: require("path").join(__dirname, "../.env") });
const mongoose = require("mongoose");

const FLOW_ID = "6a3e2e9b1e2e1511fee8476c";

async function main() {
  await mongoose.connect(process.env.MONGO_URL);
  const WabaFlow = require("../models/WabaFlow.js");

  const flow = await WabaFlow.findById(FLOW_ID);
  if (!flow) { console.error("Flow not found"); process.exit(1); }
  console.log(`Found: "${flow.name}"`);

  // Remove any leftover stale edges for these source nodes (clean slate)
  const cleanSources = new Set(["P001", "SV001"]);
  flow.edges = flow.edges.filter(e => !cleanSources.has(e.source));

  // Also remove any duplicate SP_CTA→MENU001 or FA_ROUTER→MENU001 if they exist
  flow.edges = flow.edges.filter(e => !(
    (e.source === "SP_CTA" && e.sourceHandle === "sp_btn_menu") ||
    (e.source === "FA_ROUTER" && e.sourceHandle === "faq_menu")
  ));

  // ── P001 → P_CTA (all product row IDs) ──────────────────────────────────────
  const productIds = ["p_wba","p_chatbot","p_voice","p_bulk","p_crm","p_leads","p_api","p_mktg","p_rec","p_integ"];
  for (const id of productIds) {
    flow.edges.push({ id: `e_P001_${id}`, source: "P001", target: "P_CTA", sourceHandle: id, animated: true });
  }

  // ── SV001 → SV_CTA (all service row IDs) ────────────────────────────────────
  const serviceIds = ["sv_auto","sv_voice","sv_dev","sv_crm","sv_camp","sv_api","sv_consult","sv_audit"];
  for (const id of serviceIds) {
    flow.edges.push({ id: `e_SV001_${id}`, source: "SV001", target: "SV_CTA", sourceHandle: id, animated: true });
  }

  // ── SP_CTA → MENU001 (Main Menu button) ─────────────────────────────────────
  flow.edges.push({ id: "e_SP_CTA_menu", source: "SP_CTA", target: "MENU001", sourceHandle: "sp_btn_menu", animated: true });

  // ── FA_ROUTER → MENU001 (faq_menu branch) ───────────────────────────────────
  flow.edges.push({ id: "e_FA_ROUTER_menu", source: "FA_ROUTER", target: "MENU001", sourceHandle: "faq_menu", animated: true });

  flow.markModified("edges");
  await flow.save();

  console.log("✅ Edges fixed:");
  console.log(`  P001 → P_CTA: ${productIds.length} edges`);
  console.log(`  SV001 → SV_CTA: ${serviceIds.length} edges`);
  console.log("  SP_CTA [sp_btn_menu] → MENU001");
  console.log("  FA_ROUTER [faq_menu] → MENU001");

  await mongoose.disconnect();
}

main().catch(e => { console.error(e); process.exit(1); });
