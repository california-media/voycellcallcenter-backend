/**
 * Seed a demo WhatsApp automation flow.
 * Run: node voycellcallcenter-backend/scripts/seedDemoFlow.js
 */
require("dotenv").config({ path: __dirname + "/../.env" });
const mongoose = require("mongoose");
const User = require("../models/userModel");
const WabaFlow = require("../models/WabaFlow");

async function main() {
  await mongoose.connect(process.env.MONGO_URL);
  console.log("Connected to MongoDB");

  // Find companyAdmin by email
  const admin = await User.findOne({ email: "vipul@californiamediauae.com" }).select("_id role");
  if (!admin) {
    // fallback: first companyAdmin
    const fallback = await User.findOne({ role: "companyAdmin" }).select("_id email");
    if (!fallback) { console.error("No companyAdmin found"); process.exit(1); }
    console.log("Using companyAdmin:", fallback.email);
    return createFlow(fallback._id);
  }
  console.log("Using admin:", admin._id);
  return createFlow(admin._id);
}

async function createFlow(companyAdminId) {
  const existing = await WabaFlow.findOne({ companyAdmin: companyAdminId, name: "Welcome Flow (Demo)" });
  if (existing) {
    console.log("Demo flow already exists:", existing._id);
    process.exit(0);
  }

  const flow = await WabaFlow.create({
    companyAdmin: companyAdminId,
    name: "Welcome Flow (Demo)",
    description: "Auto-reply when someone says hi or hello",
    isActive: false,
    nodes: [
      {
        id: "trigger_1",
        type: "trigger",
        position: { x: 80, y: 200 },
        data: {
          triggerType: "keyword",
          matchCriteria: "contains",
          keyword: "hi",
        },
      },
      {
        id: "text_1",
        type: "text",
        position: { x: 420, y: 200 },
        data: {
          message: "Hello! 👋 Thanks for reaching out. How can we help you today?",
        },
      },
      {
        id: "buttons_1",
        type: "interactiveButtons",
        position: { x: 760, y: 200 },
        data: {
          body: "Please choose an option below:",
          buttons: [
            { id: "btn_sales",   label: "Sales" },
            { id: "btn_support", label: "Support" },
            { id: "btn_other",   label: "Other" },
          ],
        },
      },
      {
        id: "text_sales",
        type: "text",
        position: { x: 1100, y: 80 },
        data: { message: "Great! Our sales team will contact you shortly. 🙌" },
      },
      {
        id: "text_support",
        type: "text",
        position: { x: 1100, y: 230 },
        data: { message: "Our support team is on it! Please describe your issue and we'll help you right away." },
      },
      {
        id: "text_other",
        type: "text",
        position: { x: 1100, y: 380 },
        data: { message: "Got it! We'll have someone reach out to you soon." },
      },
    ],
    edges: [
      { id: "e1", source: "trigger_1",  target: "text_1",      sourceHandle: null },
      { id: "e2", source: "text_1",     target: "buttons_1",   sourceHandle: null },
      { id: "e3", source: "buttons_1",  target: "text_sales",   sourceHandle: "btn_sales" },
      { id: "e4", source: "buttons_1",  target: "text_support", sourceHandle: "btn_support" },
      { id: "e5", source: "buttons_1",  target: "text_other",   sourceHandle: "btn_other" },
    ],
  });

  console.log("✅ Demo flow created:", flow._id);
  console.log("   Name:", flow.name);
  console.log("   Toggle active in the Automations list to enable it.");
  process.exit(0);
}

main().catch((err) => { console.error(err); process.exit(1); });
