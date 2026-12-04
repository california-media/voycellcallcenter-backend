/**
 * Migration: Merge standalone "Ask Name" / "Ask Email" Text Message nodes
 * into their adjacent CaptureInput nodes in "Voycell Lead Enquiry Automation".
 *
 * Problem: flow has  TextMessage("What's your name?") → CaptureInput(firstname)
 *   skipIfExists on CaptureInput fires AFTER the text message is already sent,
 *   so users still receive the question even when the field already exists.
 *
 * Fix: move the question text into CaptureInput.data.message, then delete the
 *   standalone Text Message node and rewire the edges.
 *
 * Run: node voycellcallcenter-backend/scripts/fix-lead-enquiry-merge-question-nodes.js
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
  console.log(`Found flow: "${flow.name}" — ${flow.nodes.length} nodes, ${flow.edges.length} edges`);

  const nodes = flow.nodes;
  const edges = flow.edges;

  // Build edge lookup: source → target, target → source
  const edgesBySource = {};
  const edgesByTarget = {};
  for (const e of edges) {
    if (!edgesBySource[e.source]) edgesBySource[e.source] = [];
    edgesBySource[e.source].push(e);
    if (!edgesByTarget[e.target]) edgesByTarget[e.target] = [];
    edgesByTarget[e.target].push(e);
  }

  const nodeById = Object.fromEntries(nodes.map((n) => [n.id, n]));

  // Find text nodes that are sole predecessor of a captureInput node
  // Pattern: textNode → captureInputNode (no other outgoing edges from textNode)
  const nodesToDelete = new Set();
  const edgesToDelete = new Set(); // edge ids to remove
  const nodePatches = {};          // captureInputId → { message, skipIfExists }

  for (const node of nodes) {
    if (node.type !== "captureInput") continue;
    const field = node.data?.field;
    if (!field || SKIP_EXEMPT.includes(field)) continue;

    // Find the single incoming edge to this captureInput
    const inEdges = edgesByTarget[node.id] || [];
    if (inEdges.length !== 1) continue; // skip if multiple inputs (branch join)

    const prevEdge = inEdges[0];
    const prevNode = nodeById[prevEdge.source];
    if (!prevNode || prevNode.type !== "text") continue;

    // The text node must have exactly one outgoing edge (to this captureInput)
    const outEdges = edgesBySource[prevNode.id] || [];
    if (outEdges.length !== 1) continue;

    const question = prevNode.data?.message || prevNode.data?.text || "";
    if (!question.trim()) continue;

    console.log(`\n  Merging: "${prevNode.data?.nodeName || prevNode.id}" (text) → "${node.data?.nodeName || node.id}" (captureInput/${field})`);
    console.log(`    Question: "${question.substring(0, 60)}${question.length > 60 ? "…" : ""}"`);

    // Rewire: prev-of-text → captureInput (replace textNode in the chain)
    const grandparentEdges = edgesByTarget[prevNode.id] || [];
    for (const gpe of grandparentEdges) {
      // Change target from textNode to captureInputNode
      console.log(`    Rewiring edge ${gpe.id}: ${gpe.source} → ${prevNode.id} becomes → ${node.id}`);
      gpe.target = node.id;
    }

    // Mark text node and its edge for deletion
    nodesToDelete.add(prevNode.id);
    edgesToDelete.add(prevEdge.id);

    // Patch the captureInput node
    nodePatches[node.id] = {
      message: question,
      skipIfExists: true,
    };
  }

  if (Object.keys(nodePatches).length === 0) {
    console.log("\nNo mergeable text→captureInput pairs found. Nothing changed.");
    await mongoose.disconnect();
    return;
  }

  // Apply patches to captureInput nodes
  const updatedNodes = nodes
    .filter((n) => !nodesToDelete.has(n.id))
    .map((n) => {
      const patch = nodePatches[n.id];
      if (!patch) return n;
      return { ...n, data: { ...n.data, ...patch } };
    });

  // Remove deleted edges + update rewired ones
  const updatedEdges = edges
    .filter((e) => !edgesToDelete.has(e.id))
    .map((e) => {
      // edgesByTarget mutations above already updated target in-place
      return e;
    });

  flow.nodes = updatedNodes;
  flow.edges = updatedEdges;
  flow.markModified("nodes");
  flow.markModified("edges");
  await flow.save();

  console.log(`\nDone — merged ${Object.keys(nodePatches).length} text node(s) into captureInput node(s).`);
  console.log(`Removed ${nodesToDelete.size} redundant text node(s) and ${edgesToDelete.size} edge(s).`);
  await mongoose.disconnect();
}

main().catch((e) => { console.error(e); process.exit(1); });
