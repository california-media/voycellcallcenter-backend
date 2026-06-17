#!/usr/bin/env node
/**
 * Seed a rich demo automation flow for info@voycell.com
 * Demonstrates: 2× Condition, 2× Jump, 2× ABSplit, 2× SetVariable
 *
 * Run: node voycellcallcenter-backend/scripts/seedDemoFlow.js
 */

require("dotenv").config({ path: require("path").join(__dirname, "../.env") });
const mongoose = require("mongoose");

const MONGO_URI = process.env.MONGO_URI || process.env.MONGO_URL || process.env.MONGODB_URI;
const COMPANY_ADMIN_ID = "69eb5bc5fc28fbdd1e774e44"; // info@voycell.com
const FLOW_NAME = "🎓 Demo: Customer Support Routing";

// ── Nodes ─────────────────────────────────────────────────────────────────────

const nodes = [
  // ── 1. Trigger ──────────────────────────────────────────────────────────────
  {
    id: "n_trigger",
    type: "trigger",
    position: { x: 80, y: 400 },
    data: {
      nodeName: "Support Trigger",
      triggerType: "keyword",
      keyword: "support",
      matchCriteria: "contains",
    },
  },

  // ── 2. Welcome text ──────────────────────────────────────────────────────────
  {
    id: "n_welcome",
    type: "text",
    position: { x: 320, y: 400 },
    data: {
      nodeName: "Welcome Message",
      message:
        "Hi {{firstname}}! 👋 Welcome to Voycell Support.\nI'll route your query to the right team right away.",
    },
  },

  // ── 3. SetVariable #1 — initialize retry_count ───────────────────────────────
  // WHY: Track how many times the user had to retry describing their issue.
  {
    id: "n_sv1",
    type: "setVariable",
    position: { x: 560, y: 400 },
    data: {
      nodeName: "Init: retry_count = 0",
      varName: "retry_count",
      value: "0",
      valueSource: "static",
    },
  },

  // ── 4. Department selection buttons ──────────────────────────────────────────
  {
    id: "n_buttons",
    type: "interactiveButtons",
    position: { x: 800, y: 400 },
    data: {
      nodeName: "Dept Selection",
      body: "What do you need help with today?",
      footer: "Voycell Support Bot",
      buttons: [
        { id: "billing_issue", label: "💳 Billing Issue" },
        { id: "tech_problem",  label: "🔧 Technical Problem" },
      ],
    },
  },

  // ── 5. Condition #1 — route by department ────────────────────────────────────
  // Checks the button answer stored as ans_n_buttons in session variables.
  // Branch "b_billing" matches if the answer text contains "billing".
  // No match → falls through to "default" edge → tech path.
  {
    id: "n_cond1",
    type: "condition",
    position: { x: 1040, y: 400 },
    data: {
      nodeName: "Route by Department",
      branches: [
        {
          key: "b_billing",
          label: "Billing Issue",
          logic: "ALL",
          conditions: [
            {
              field: "_custom",
              customField: "ans_n_buttons",
              operator: "contains",
              value: "billing",
            },
          ],
        },
      ],
    },
  },

  // ═══════════════════════════ BILLING PATH ════════════════════════════════════

  // ── 6. SetVariable #2 — tag dept = billing ───────────────────────────────────
  // WHY: Lets later nodes / reports know which department handled this contact.
  {
    id: "n_sv2",
    type: "setVariable",
    position: { x: 1280, y: 130 },
    data: {
      nodeName: "Set: dept = billing",
      varName: "dept",
      value: "billing",
      valueSource: "static",
    },
  },

  // ── 7. Ask for Order ID ───────────────────────────────────────────────────────
  {
    id: "n_bill_ask",
    type: "text",
    position: { x: 1520, y: 130 },
    data: {
      nodeName: "Ask Order ID",
      message:
        "Please share your Order ID so I can look up your billing details:",
    },
  },

  // ── 8. Capture Order ID (saves user's reply to the 'notes' contact field) ────
  {
    id: "n_cap_order",
    type: "captureInput",
    position: { x: 1760, y: 130 },
    data: {
      nodeName: "Capture Order ID",
      field: "notes",
    },
  },

  // ── 9. ABSplit #1 — Refund 60% vs Callback 40% ───────────────────────────────
  // WHY: Some users get an instant refund (cheaper), others get a call-back
  //      (personalised but costly). A/B split lets you measure which works better.
  {
    id: "n_abs1",
    type: "abSplit",
    position: { x: 2000, y: 130 },
    data: {
      nodeName: "Billing Split (60/40)",
      percentA: 60,
    },
  },

  // ── 10. Path A (60%) — Refund initiated ──────────────────────────────────────
  {
    id: "n_text_refund",
    type: "text",
    position: { x: 2240, y: 30 },
    data: {
      nodeName: "Refund Initiated",
      message:
        "✅ Your refund has been initiated!\nYou'll receive the credited amount within 3–5 business days.\nThank you for your patience, {{firstname}}.",
    },
  },

  // ── 11. Path B (40%) — Callback scheduled ────────────────────────────────────
  {
    id: "n_text_callback",
    type: "text",
    position: { x: 2240, y: 270 },
    data: {
      nodeName: "Callback Scheduled",
      message:
        "📞 Our billing specialist will call you within 2 hours.\nPlease keep your phone reachable.",
    },
  },

  // ── 12. Jump #1 — after refund, merge both billing paths into the CSAT node ──
  // WHY: Both billing outcomes (refund & callback) should end at CSAT.
  //      Jump lets the refund path "skip over" the callback branch and land
  //      directly on CSAT — no duplicate CSAT nodes needed.
  {
    id: "n_jump1",
    type: "jump",
    position: { x: 2480, y: 30 },
    data: {
      nodeName: "Jump → CSAT (after Refund)",
      targetNodeId: "n_csat",
    },
  },

  // ═══════════════════════════ TECH PATH ═══════════════════════════════════════

  // ── 13. Ask for tech issue ────────────────────────────────────────────────────
  {
    id: "n_tech_ask",
    type: "text",
    position: { x: 1280, y: 680 },
    data: {
      nodeName: "Ask Tech Issue",
      message:
        "🔧 Technical support selected!\nPlease describe your issue in detail so I can route it correctly:",
    },
  },

  // ── 14. Capture tech issue ────────────────────────────────────────────────────
  {
    id: "n_cap_issue",
    type: "captureInput",
    position: { x: 1520, y: 680 },
    data: {
      nodeName: "Capture Issue",
      field: "notes",
    },
  },

  // ── 15. Condition #2 — retry gate: was the answer empty? ─────────────────────
  // WHY: CaptureInput advances on any reply, even blank. The condition checks
  //      the saved session answer (ans_n_cap_issue). If empty → retry loop.
  //      If not empty → route to ABSplit for resolution.
  {
    id: "n_cond2",
    type: "condition",
    position: { x: 1760, y: 680 },
    data: {
      nodeName: "Issue Described?",
      branches: [
        {
          key: "b_empty",
          label: "Empty — Retry",
          logic: "ALL",
          conditions: [
            {
              field: "_custom",
              customField: "ans_n_cap_issue",
              operator: "empty",
            },
          ],
        },
      ],
    },
  },

  // ── 16. Retry prompt ─────────────────────────────────────────────────────────
  {
    id: "n_retry_text",
    type: "text",
    position: { x: 2000, y: 550 },
    data: {
      nodeName: "Retry Prompt",
      message:
        "❓ I didn't catch your issue. Please type a brief description of your problem and I'll help you right away:",
    },
  },

  // ── 17. Jump #2 — retry loop: sends flow back to capture_issue ───────────────
  // WHY: Demonstrate backward Jump for retry logic. Max 10 iterations enforced
  //      by the engine to prevent infinite loops.
  {
    id: "n_jump2",
    type: "jump",
    position: { x: 2240, y: 550 },
    data: {
      nodeName: "Jump → Retry Capture Issue",
      targetNodeId: "n_cap_issue",
    },
  },

  // ── 18. ABSplit #2 — Tier 2 escalation 50% vs Support queue 50% ──────────────
  // WHY: Randomly assign contacts to two tech resolution tracks to A/B test
  //      which gives better satisfaction scores.
  {
    id: "n_abs2",
    type: "abSplit",
    position: { x: 2000, y: 830 },
    data: {
      nodeName: "Tech Resolution Split (50/50)",
      percentA: 50,
    },
  },

  // ── 19. Path A (50%) — Tier 2 escalation ─────────────────────────────────────
  {
    id: "n_tier2",
    type: "text",
    position: { x: 2240, y: 730 },
    data: {
      nodeName: "Tier 2 Escalation",
      message:
        "🚀 Your issue has been escalated to our Tier 2 engineering team.\nExpected response time: 30 minutes. We'll keep you updated.",
    },
  },

  // ── 20. Path B (50%) — Support queue ─────────────────────────────────────────
  {
    id: "n_queue",
    type: "text",
    position: { x: 2240, y: 930 },
    data: {
      nodeName: "Support Queue",
      message:
        "📋 You've been added to our support queue.\nEstimated wait time: 45 minutes. We'll text you as soon as an agent is available.",
    },
  },

  // ── 21. CSAT ─────────────────────────────────────────────────────────────────
  {
    id: "n_csat",
    type: "csat",
    position: { x: 2720, y: 400 },
    data: { nodeName: "CSAT Survey" },
  },
];

// ── Edges ─────────────────────────────────────────────────────────────────────

const edges = [
  // Main trunk
  { id: "e1", source: "n_trigger", target: "n_welcome" },
  { id: "e2", source: "n_welcome", target: "n_sv1" },
  { id: "e3", source: "n_sv1",     target: "n_buttons" },
  { id: "e4", source: "n_buttons", target: "n_cond1" },

  // Condition #1 routing
  { id: "e5",  source: "n_cond1",       target: "n_sv2",          sourceHandle: "b_billing", label: "💳 Billing" },
  { id: "e6",  source: "n_cond1",       target: "n_tech_ask",     sourceHandle: "default",   label: "🔧 Technical" },

  // Billing path
  { id: "e7",  source: "n_sv2",         target: "n_bill_ask" },
  { id: "e8",  source: "n_bill_ask",    target: "n_cap_order" },
  { id: "e9",  source: "n_cap_order",   target: "n_abs1" },

  // ABSplit #1 routing
  { id: "e10", source: "n_abs1",        target: "n_text_refund",  sourceHandle: "path_a",    label: "60% Refund" },
  { id: "e11", source: "n_abs1",        target: "n_text_callback",sourceHandle: "path_b",    label: "40% Callback" },

  // Billing outcomes
  { id: "e12", source: "n_text_refund",   target: "n_jump1" },
  { id: "e13", source: "n_text_callback", target: "n_csat" },

  // Tech path
  { id: "e14", source: "n_tech_ask",    target: "n_cap_issue" },
  { id: "e15", source: "n_cap_issue",   target: "n_cond2" },

  // Condition #2 routing
  { id: "e16", source: "n_cond2",       target: "n_retry_text",   sourceHandle: "b_empty",   label: "❓ Empty — Retry" },
  { id: "e17", source: "n_cond2",       target: "n_abs2",         sourceHandle: "default",   label: "✅ Has Issue" },

  // Retry loop: retry_text → jump2 (jump2 targets n_cap_issue via data.targetNodeId)
  { id: "e18", source: "n_retry_text",  target: "n_jump2" },

  // ABSplit #2 routing
  { id: "e19", source: "n_abs2",        target: "n_tier2",        sourceHandle: "path_a",    label: "50% Tier 2" },
  { id: "e20", source: "n_abs2",        target: "n_queue",        sourceHandle: "path_b",    label: "50% Queue" },

  // Tech outcomes → CSAT
  { id: "e21", source: "n_tier2",       target: "n_csat" },
  { id: "e22", source: "n_queue",       target: "n_csat" },
];

// ── Seed ──────────────────────────────────────────────────────────────────────

async function seed() {
  if (!MONGO_URI) {
    console.error("❌  MONGO_URI / MONGO_URL not set in .env");
    process.exit(1);
  }

  await mongoose.connect(MONGO_URI);
  console.log("✅  MongoDB connected");

  const WabaFlow = require("../models/WabaFlow");

  // Idempotent — remove existing demo flow so re-runs are safe
  const removed = await WabaFlow.deleteOne({
    companyAdmin: COMPANY_ADMIN_ID,
    name: FLOW_NAME,
  });
  if (removed.deletedCount) {
    console.log("🗑️   Removed existing demo flow (re-seeding)");
  }

  const flow = await WabaFlow.create({
    companyAdmin: COMPANY_ADMIN_ID,
    name: FLOW_NAME,
    description:
      "Demo flow showing Condition (×2), Jump (×2), ABSplit (×2), SetVariable (×2) " +
      "in a realistic customer support routing scenario. Billing & Tech paths.",
    nodes,
    edges,
    isActive: false,
    cancelKeyword: "quit",
    cancelReply: "Session cancelled. Type 'support' to start again.",
    timeoutHours: 24,
    timeoutReply:
      "Your support session timed out. Type 'support' to start a new one.",
  });

  console.log(`\n✅  Demo flow created!`);
  console.log(`   ID     : ${flow._id}`);
  console.log(`   Name   : ${flow.name}`);
  console.log(`   Nodes  : ${flow.nodes.length} (trigger, text, setVariable×2, interactiveButtons,`);
  console.log(`            condition×2, captureInput×2, abSplit×2, jump×2, csat)`);
  console.log(`   Edges  : ${flow.edges.length}`);
  console.log(`   Active : false — activate in the Automations list when ready\n`);
  console.log(`   Flow map:`);
  console.log(`   Trigger(support) → Welcome → SetVar(retry=0) → Buttons`);
  console.log(`   Buttons → Condition#1`);
  console.log(`     ├─ Billing → SetVar(dept=billing) → Ask Order → CaptureInput`);
  console.log(`     │            → ABSplit#1(60/40)`);
  console.log(`     │              ├─ 60% → Refund msg → Jump#1 → CSAT`);
  console.log(`     │              └─ 40% → Callback msg ──────────→ CSAT`);
  console.log(`     └─ Tech   → Ask Issue → CaptureInput → Condition#2`);
  console.log(`                  ├─ empty → Retry msg → Jump#2 ↩ CaptureInput`);
  console.log(`                  └─ ok    → ABSplit#2(50/50)`);
  console.log(`                              ├─ 50% → Tier2 msg → CSAT`);
  console.log(`                              └─ 50% → Queue msg → CSAT\n`);

  await mongoose.disconnect();
}

seed().catch((err) => {
  console.error("❌  Seed failed:", err.message);
  mongoose.disconnect().catch(() => {});
  process.exit(1);
});
