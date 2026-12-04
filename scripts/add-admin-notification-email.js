/**
 * Migration: Add admin notification sendEmail node after contact confirmation email
 *
 * Chain after this script:
 *   D_CONF → se_3bd3db05343245a2 (contact email) → se_admin_xxx (admin notification) → [end]
 *
 * Run: node voycellcallcenter-backend/scripts/add-admin-notification-email.js
 */
require("dotenv").config({ path: require("path").join(__dirname, "../.env") });
const mongoose = require("mongoose");
const crypto = require("crypto");

const FLOW_ID = "6a3e2e9b1e2e1511fee8476c";
const CONTACT_EMAIL_NODE_ID = "se_3bd3db05343245a2";

async function main() {
  await mongoose.connect(process.env.MONGO_URL);
  const WabaFlow = require("../models/WabaFlow.js");

  const flow = await WabaFlow.findById(FLOW_ID);
  if (!flow) { console.error("Flow not found"); process.exit(1); }
  console.log(`Found: "${flow.name}" — ${flow.nodes.length} nodes, ${flow.edges.length} edges\n`);

  const nodes = flow.nodes;
  const edges = flow.edges;

  // Check if admin notification node already exists
  const existingAdminNode = nodes.find(
    (n) => n.type === "sendEmail" && n.data?.nodeName?.includes("Admin Notification")
  );
  if (existingAdminNode) {
    console.log(`[SKIP] Admin notification node already exists (${existingAdminNode.id})`);
    await mongoose.disconnect();
    return;
  }

  // Find contact email node
  const contactEmailNode = nodes.find((n) => n.id === CONTACT_EMAIL_NODE_ID);
  if (!contactEmailNode) {
    console.error(`Contact email node ${CONTACT_EMAIL_NODE_ID} not found`);
    process.exit(1);
  }

  // Build admin notification node
  const adminNodeId = "se_admin_" + crypto.randomUUID().replace(/-/g, "").substring(0, 10);
  const adminNode = {
    id: adminNodeId,
    type: "sendEmail",
    position: {
      x: (contactEmailNode.position?.x || 0) + 350,
      y: (contactEmailNode.position?.y || 0),
    },
    data: {
      nodeName: "Admin Notification — Demo Booked",
      toEmail: "{{adminEmail}}",
      subject: "New Demo Request — {{firstname}} from {{company}}",
      emailProvider: "google",
      body: `<p>Hi {{adminName}},</p>
<p>A new demo has been scheduled via the WhatsApp automation. Here are the details:</p>
<table style="border-collapse:collapse;width:100%;font-family:sans-serif;font-size:14px;">
  <tr><td style="padding:6px 12px;font-weight:600;color:#374151;width:160px;">Name</td><td style="padding:6px 12px;">{{firstname}} {{lastname}}</td></tr>
  <tr style="background:#f9fafb;"><td style="padding:6px 12px;font-weight:600;color:#374151;">Email</td><td style="padding:6px 12px;">{{email}}</td></tr>
  <tr><td style="padding:6px 12px;font-weight:600;color:#374151;">Phone</td><td style="padding:6px 12px;">{{phone}}</td></tr>
  <tr style="background:#f9fafb;"><td style="padding:6px 12px;font-weight:600;color:#374151;">Company</td><td style="padding:6px 12px;">{{company}}</td></tr>
  <tr><td style="padding:6px 12px;font-weight:600;color:#374151;">Preferred Date</td><td style="padding:6px 12px;">{{demo_date}}</td></tr>
  <tr style="background:#f9fafb;"><td style="padding:6px 12px;font-weight:600;color:#374151;">Requirements</td><td style="padding:6px 12px;">{{ans_D006}}</td></tr>
  <tr><td style="padding:6px 12px;font-weight:600;color:#374151;">Meet Link</td><td style="padding:6px 12px;"><a href="{{meetLink}}">{{meetLink}}</a></td></tr>
  <tr style="background:#f9fafb;"><td style="padding:6px 12px;font-weight:600;color:#374151;">Scheduled Time</td><td style="padding:6px 12px;">{{meetTime}}</td></tr>
</table>
<p style="margin-top:16px;color:#6b7280;font-size:13px;">This notification was sent automatically by the Voycell Lead Enquiry flow.</p>`,
    },
  };

  // Find what comes after the contact email node (to rewire)
  const edgeAfterContact = edges.find((e) => e.source === CONTACT_EMAIL_NODE_ID);

  // Insert admin node after contact email node
  if (edgeAfterContact) {
    const originalTarget = edgeAfterContact.target;
    edgeAfterContact.target = adminNodeId;
    console.log(`[REWIRE] ${CONTACT_EMAIL_NODE_ID} → ${originalTarget} becomes ${CONTACT_EMAIL_NODE_ID} → ${adminNodeId}`);

    edges.push({
      id: "e_" + crypto.randomUUID().replace(/-/g, "").substring(0, 16),
      source: adminNodeId,
      target: originalTarget,
    });
    console.log(`[ADD] Edge ${adminNodeId} → ${originalTarget}`);
  } else {
    // No outgoing edge from contact email — just add edge from contact to admin
    edges.push({
      id: "e_" + crypto.randomUUID().replace(/-/g, "").substring(0, 16),
      source: CONTACT_EMAIL_NODE_ID,
      target: adminNodeId,
    });
    console.log(`[ADD] Edge ${CONTACT_EMAIL_NODE_ID} → ${adminNodeId}`);
  }

  nodes.push(adminNode);
  console.log(`[ADD] Admin notification node ${adminNodeId}`);

  flow.nodes = nodes;
  flow.edges = edges;
  flow.markModified("nodes");
  flow.markModified("edges");
  await flow.save();

  console.log(`\nDone — flow now has ${flow.nodes.length} nodes, ${flow.edges.length} edges.`);
  await mongoose.disconnect();
}

main().catch((e) => { console.error(e); process.exit(1); });
