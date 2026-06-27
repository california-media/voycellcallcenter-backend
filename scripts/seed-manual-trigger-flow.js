#!/usr/bin/env node
/**
 * Seed a simple "Manual Trigger" flow for info@voycell.com
 * Shows up in the "Start Automation Flow" modal in WhatsApp chat.
 *
 * Run: node voycellcallcenter-backend/scripts/seed-manual-trigger-flow.js
 */

require("dotenv").config({ path: require("path").join(__dirname, "../.env") });
const mongoose = require("mongoose");

const MONGO_URI = process.env.MONGO_URI || process.env.MONGO_URL || process.env.MONGODB_URI;
const COMPANY_ADMIN_ID = "69eb5bc5fc28fbdd1e774e44";
const FLOW_NAME = "Quick Introduction";

const nodes = [
  {
    id: "n_trigger",
    type: "trigger",
    position: { x: 80, y: 200 },
    data: {
      nodeName: "Manual Start",
      triggerType: "manual",
    },
  },
  {
    id: "n_greeting",
    type: "text",
    position: { x: 320, y: 200 },
    data: {
      nodeName: "Greeting",
      message: "Hi {{firstname}}! 👋 Thanks for reaching out to Voycell.\nHow can we help you today?",
    },
  },
];

const edges = [
  { id: "e1", source: "n_trigger", target: "n_greeting", sourceHandle: null },
];

async function seed() {
  if (!MONGO_URI) { console.error("MONGO_URI not set"); process.exit(1); }

  await mongoose.connect(MONGO_URI);
  console.log("Connected to MongoDB");

  const WabaFlow = require("../models/WabaFlow");

  const existing = await WabaFlow.findOne({ companyAdmin: COMPANY_ADMIN_ID, name: FLOW_NAME });
  if (existing) {
    console.log(`Flow "${FLOW_NAME}" already exists (id=${existing._id}) — skipping.`);
    await mongoose.disconnect();
    return;
  }

  const flow = await WabaFlow.create({
    companyAdmin: COMPANY_ADMIN_ID,
    name: FLOW_NAME,
    description: "Simple greeting flow started manually from the chat window.",
    nodes,
    edges,
    isActive: true,
    cancelKeyword: "stop",
    cancelReply: "Flow cancelled. Type anything to start again.",
    timeoutHours: 24,
  });

  console.log(`✅ Created flow "${flow.name}" id=${flow._id} isActive=true`);
  await mongoose.disconnect();
}

seed().catch((e) => { console.error(e); process.exit(1); });
