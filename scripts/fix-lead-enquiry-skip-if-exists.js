/**
 * Migration: Set skipIfExists=true on all captureInput nodes in
 * "Voycell Lead Enquiry Automation" for fields that can already exist
 * on a contact/lead record (firstname, lastname, email, company, etc.).
 *
 * Fields explicitly excluded: notes (append-only), attachment (never skip).
 *
 * Run: node voycellcallcenter-backend/scripts/fix-lead-enquiry-skip-if-exists.js
 */
require("dotenv").config({ path: require("path").join(__dirname, "../.env") });
const mongoose = require("mongoose");

const FLOW_ID = "6a3e2e9b1e2e1511fee8476c";
const SKIP_EXEMPT = ["notes", "attachment"];

async function main() {
  await mongoose.connect(process.env.MONGO_URL);
  const WabaFlow = require("../models/WabaFlow.js");

  const flow = await WabaFlow.findById(FLOW_ID);
  if (!flow) { console.error("Flow not found:", FLOW_ID); process.exit(1); }
  console.log(`Found flow: "${flow.name}" — ${flow.nodes.length} nodes`);

  let changed = 0;
  const updatedNodes = flow.nodes.map((node) => {
    if (node.type !== "captureInput") return node;
    const field = node.data?.field;
    if (!field || SKIP_EXEMPT.includes(field)) return node;

    if (node.data.skipIfExists === true) {
      console.log(`  [skip] "${node.data.nodeName || node.id}" (${field}) — already set`);
      return node;
    }

    console.log(`  [set]  "${node.data.nodeName || node.id}" (${field}) → skipIfExists=true`);
    changed++;
    return {
      ...node,
      data: { ...node.data, skipIfExists: true },
    };
  });

  if (changed === 0) {
    console.log("Nothing to update — all eligible nodes already have skipIfExists=true.");
    await mongoose.disconnect();
    return;
  }

  flow.nodes = updatedNodes;
  flow.markModified("nodes");
  await flow.save();
  console.log(`\nSaved — ${changed} node(s) updated.`);
  await mongoose.disconnect();
}

main().catch((e) => { console.error(e); process.exit(1); });
