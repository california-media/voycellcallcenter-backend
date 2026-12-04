/**
 * Migration: Add sendEmail nodes to "Voycell Lead Enquiry Automation"
 * wherever confirmation text nodes promise an email will be sent.
 *
 * Target nodes:
 *  - D_CONF (Demo Confirmation)  — "📧 A confirmation will be sent to *{{email}}*"
 *  - SP_CONF (Support Confirmation) — if text mentions email
 *
 * Run: node voycellcallcenter-backend/scripts/add-send-email-nodes.js
 */
require("dotenv").config({ path: require("path").join(__dirname, "../.env") });
const mongoose = require("mongoose");
const crypto = require("crypto");

const FLOW_ID = "6a3e2e9b1e2e1511fee8476c";

// Nodes that promise an email confirmation. Key = nodeName substring to match.
// value = sendEmail data to inject.
const EMAIL_PROMISES = [
  {
    matchName: /D_CONF|Demo.Confirm/i,
    matchText: /confirmation.+sent.+email|email.+confirmation/i,
    emailNodeName: "Send Demo Confirmation Email",
    subject: "Your Voycell Demo Request — Confirmation",
    body: `<p>Hi {{firstname}},</p>
<p>Thank you for requesting a Voycell demo! We have received your request and our team will reach out to schedule your session shortly.</p>
<p><strong>Your details:</strong><br/>
Name: {{firstname}} {{lastname}}<br/>
Email: {{email}}<br/>
Company: {{company}}</p>
<p>If you have any questions in the meantime, feel free to reply to this email.</p>
<p>Best regards,<br/>The Voycell Team</p>`,
    toEmail: "{{email}}",
    emailProvider: "default",
  },
  {
    matchName: /SP_CONF|Support.Confirm/i,
    matchText: /email|ticket.+email|confirmation/i,
    emailNodeName: "Send Support Ticket Confirmation Email",
    subject: "Your Voycell Support Ticket — Confirmation",
    body: `<p>Hi {{firstname}},</p>
<p>Thank you for contacting Voycell Support. Your support ticket has been created and our team will get back to you shortly.</p>
<p><strong>Your details:</strong><br/>
Name: {{firstname}} {{lastname}}<br/>
Email: {{email}}</p>
<p>If you have any questions, feel free to reply to this email.</p>
<p>Best regards,<br/>The Voycell Support Team</p>`,
    toEmail: "{{email}}",
    emailProvider: "default",
  },
];

async function main() {
  await mongoose.connect(process.env.MONGO_URL);
  const WabaFlow = require("../models/WabaFlow.js");

  const flow = await WabaFlow.findById(FLOW_ID);
  if (!flow) { console.error("Flow not found:", FLOW_ID); process.exit(1); }
  console.log(`Found flow: "${flow.name}" — ${flow.nodes.length} nodes, ${flow.edges.length} edges\n`);

  // Print all text/sendMessage nodes to spot email-promising ones
  console.log("=== Text nodes in flow ===");
  for (const n of flow.nodes) {
    if (n.type === "text" || n.type === "sendMessage") {
      const msg = n.data?.message || n.data?.text || "";
      if (msg.length > 0) {
        console.log(`  [${n.id}] "${n.data?.nodeName || n.id}" — ${msg.substring(0, 120).replace(/\n/g, " ")}`);
      }
    }
  }

  const nodes = [...flow.nodes];
  const edges = [...flow.edges];

  const edgesBySource = {};
  const edgesByTarget = {};
  for (const e of edges) {
    if (!edgesBySource[e.source]) edgesBySource[e.source] = [];
    edgesBySource[e.source].push(e);
    if (!edgesByTarget[e.target]) edgesByTarget[e.target] = [];
    edgesByTarget[e.target].push(e);
  }

  const newNodes = [];
  const newEdges = [];
  let addedCount = 0;

  for (const target of EMAIL_PROMISES) {
    // Find matching text node
    const matchNode = flow.nodes.find(
      (n) =>
        (n.type === "text" || n.type === "sendMessage") &&
        (target.matchName.test(n.data?.nodeName || "") || target.matchName.test(n.id)) &&
        target.matchText.test(n.data?.message || n.data?.text || ""),
    );

    if (!matchNode) {
      console.log(`\n[SKIP] No match for pattern ${target.matchName} + ${target.matchText}`);
      continue;
    }

    console.log(`\n[MATCH] "${matchNode.data?.nodeName || matchNode.id}" (${matchNode.id})`);
    console.log(`  Text: "${(matchNode.data?.message || "").substring(0, 100).replace(/\n/g, " ")}"`);

    // Check if sendEmail already added after this node
    const existingNext = (edgesBySource[matchNode.id] || [])
      .map((e) => flow.nodes.find((n) => n.id === e.target))
      .filter(Boolean);
    const alreadyHasEmail = existingNext.some((n) => n.type === "sendEmail");
    if (alreadyHasEmail) {
      console.log(`  [SKIP] sendEmail node already exists after this node`);
      continue;
    }

    // Create sendEmail node
    const newId = "se_" + crypto.randomUUID().replace(/-/g, "").substring(0, 16);
    const matchPos = matchNode.position || { x: 0, y: 0 };
    const newNode = {
      id: newId,
      type: "sendEmail",
      position: { x: matchPos.x + 300, y: matchPos.y },
      data: {
        nodeName: target.emailNodeName,
        subject: target.subject,
        body: target.body,
        toEmail: target.toEmail,
        emailProvider: target.emailProvider,
      },
    };

    // The existing outgoing edges from matchNode now become edges from newNode
    // (i.e. sendEmail inherits matchNode's children)
    const existingOutgoing = edgesBySource[matchNode.id] || [];
    if (existingOutgoing.length > 0) {
      console.log(`  Inheriting ${existingOutgoing.length} outgoing edge(s) from "${matchNode.data?.nodeName}"`);
      for (const e of existingOutgoing) {
        e.source = newId; // rewire source to sendEmail node
      }
    }

    // Wire matchNode → sendEmail
    const newEdge = {
      id: "e_" + crypto.randomUUID().replace(/-/g, "").substring(0, 16),
      source: matchNode.id,
      target: newId,
      type: "smoothstep",
    };

    newNodes.push(newNode);
    newEdges.push(newEdge);
    addedCount++;

    console.log(`  → Adding sendEmail node "${target.emailNodeName}" (${newId})`);
    console.log(`  → Edge: ${matchNode.id} → ${newId}`);
  }

  if (addedCount === 0) {
    console.log("\nNothing to add — all targets already have sendEmail nodes or no matches found.");
    await mongoose.disconnect();
    return;
  }

  flow.nodes = [...nodes, ...newNodes];
  flow.edges = [...edges, ...newEdges];
  flow.markModified("nodes");
  flow.markModified("edges");
  await flow.save();

  console.log(`\nDone — added ${addedCount} sendEmail node(s). Flow now has ${flow.nodes.length} nodes, ${flow.edges.length} edges.`);
  await mongoose.disconnect();
}

main().catch((e) => { console.error(e); process.exit(1); });
