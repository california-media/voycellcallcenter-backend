/**
 * Migration: Add scheduleMeeting node to "Voycell Lead Enquiry Automation"
 *
 * Changes:
 *  1. Set varName="demo_date" on D005 (captureInput: demo date) so the value
 *     is accessible as {{demo_date}} in later nodes.
 *  2. Insert scheduleMeeting node between D006 and D_CONF.
 *  3. Update D_CONF text to reference {{meetLink}} and {{meetTime}}.
 *  4. Update sendEmail node body to include {{meetLink}}.
 *
 * Run: node voycellcallcenter-backend/scripts/add-schedule-meeting-node.js
 */
require("dotenv").config({ path: require("path").join(__dirname, "../.env") });
const mongoose = require("mongoose");
const crypto = require("crypto");

const FLOW_ID = "6a3e2e9b1e2e1511fee8476c";

async function main() {
  await mongoose.connect(process.env.MONGO_URL);
  const WabaFlow = require("../models/WabaFlow.js");

  const flow = await WabaFlow.findById(FLOW_ID);
  if (!flow) { console.error("Flow not found"); process.exit(1); }
  console.log(`Found: "${flow.name}" — ${flow.nodes.length} nodes, ${flow.edges.length} edges\n`);

  const nodes = flow.nodes;
  const edges = flow.edges;

  // ── 1. Set varName on D005 (Capture Demo Date) ───────────────────────────
  const d005 = nodes.find((n) => n.id === "D005");
  if (!d005) { console.error("D005 not found"); process.exit(1); }
  if (d005.data.varName === "demo_date") {
    console.log("[SKIP] D005 already has varName=demo_date");
  } else {
    d005.data = { ...d005.data, varName: "demo_date" };
    console.log("[SET] D005.varName = demo_date");
  }

  // ── 2. Insert scheduleMeeting between D006 → D_CONF ──────────────────────
  const existingSmNode = nodes.find((n) => n.type === "scheduleMeeting");
  if (existingSmNode) {
    console.log(`[SKIP] scheduleMeeting node already exists (${existingSmNode.id})`);
  } else {
    const dConf = nodes.find((n) => n.id === "D_CONF");
    const d006  = nodes.find((n) => n.id === "D006");
    if (!dConf || !d006) { console.error("D_CONF or D006 not found"); process.exit(1); }

    const smId = "sm_demo_" + crypto.randomUUID().replace(/-/g, "").substring(0, 8);
    const smPos = {
      x: (d006.position?.x || 0) + 300,
      y: (d006.position?.y || 0),
    };

    const smNode = {
      id: smId,
      type: "scheduleMeeting",
      position: smPos,
      data: {
        nodeName: "Schedule Demo Meeting",
        provider: "google",
        title: "Voycell Demo — {{firstname}}",
        description: "Demo meeting with {{firstname}} from {{company}}.\n\nRequirements: {{ans_D006}}\nPreferred time: {{demo_date}}",
        dateVar: "demo_date",
        duration: 60,
        timezone: "Asia/Dubai",
        meetLinkVar: "meetLink",
        meetTimeVar: "meetTime",
      },
    };

    // Rewire: edge D006 → D_CONF becomes D006 → smNode
    const d006ToDConf = edges.find((e) => e.source === "D006" && e.target === "D_CONF");
    if (d006ToDConf) {
      d006ToDConf.target = smId;
      console.log(`[REWIRE] D006 → D_CONF becomes D006 → ${smId}`);
    } else {
      console.warn("[WARN] No edge D006 → D_CONF found, adding new edge");
    }

    // New edge: smNode → D_CONF
    const newEdge = {
      id: "e_" + crypto.randomUUID().replace(/-/g, "").substring(0, 16),
      source: smId,
      target: "D_CONF",
      type: "smoothstep",
    };

    nodes.push(smNode);
    edges.push(newEdge);
    console.log(`[ADD] scheduleMeeting node ${smId}`);
    console.log(`[ADD] Edge ${smId} → D_CONF`);
  }

  // ── 3. Update D_CONF text to mention meetLink / meetTime ─────────────────
  const dConf = nodes.find((n) => n.id === "D_CONF");
  const currentMsg = dConf?.data?.message || "";
  if (currentMsg.includes("{{meetLink}}")) {
    console.log("[SKIP] D_CONF already references {{meetLink}}");
  } else if (dConf) {
    dConf.data = {
      ...dConf.data,
      message: currentMsg.replace(
        /our product specialists? will reach out shortly/i,
        "your demo is confirmed for *{{meetTime}}*.\n\n🔗 Join here: {{meetLink}}\n\nIf the link doesn't work, one of our product specialists will reach out shortly",
      ),
    };
    console.log("[UPDATE] D_CONF message updated to include {{meetLink}} and {{meetTime}}");
  }

  // ── 4. Update sendEmail body to include meetLink ──────────────────────────
  const seNode = nodes.find((n) => n.type === "sendEmail" && n.data?.nodeName?.includes("Demo Confirmation"));
  if (!seNode) {
    console.log("[SKIP] Demo Confirmation sendEmail node not found");
  } else if ((seNode.data?.body || "").includes("{{meetLink}}")) {
    console.log("[SKIP] sendEmail body already includes {{meetLink}}");
  } else {
    seNode.data = {
      ...seNode.data,
      body: `<p>Hi {{firstname}},</p>
<p>Great news — your Voycell demo has been scheduled!</p>
<p><strong>📅 Date & Time:</strong> {{meetTime}}<br/>
<strong>🔗 Meeting Link:</strong> <a href="{{meetLink}}">{{meetLink}}</a></p>
<p><strong>Your details:</strong><br/>
Name: {{firstname}} {{lastname}}<br/>
Email: {{email}}<br/>
Company: {{company}}</p>
<p>If you have any questions before the demo, feel free to reply to this email.</p>
<p>Best regards,<br/>The Voycell Team</p>`,
    };
    console.log("[UPDATE] sendEmail body updated to include {{meetLink}}");
  }

  // ── Save ──────────────────────────────────────────────────────────────────
  flow.nodes = nodes;
  flow.edges = edges;
  flow.markModified("nodes");
  flow.markModified("edges");
  await flow.save();

  console.log(`\nDone — flow now has ${flow.nodes.length} nodes, ${flow.edges.length} edges.`);
  await mongoose.disconnect();
}

main().catch((e) => { console.error(e); process.exit(1); });
