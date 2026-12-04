/**
 * Migration: Replace text+captureInput+condition menu nodes in
 * "Voycell Lead Enquiry Automation" with a single interactiveList node.
 *
 * Run: node voycellcallcenter-backend/scripts/fix-lead-enquiry-menu.js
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

  // ── New menu node ────────────────────────────────────────────────────────────
  const MENU_ID = "MENU001";
  const menuNode = {
    id: MENU_ID,
    type: "interactiveList",
    position: { x: 420, y: 300 },
    data: {
      nodeName: "Main Menu",
      headerType: "text",
      headerText: "VOYCELL",
      body: "👋 Hi {{firstname}}!\n\nWelcome to *VOYCELL* — your AI-powered communication platform.\n\nPlease select an option below to get started 👇",
      footer: "Voycell Support Bot",
      buttonLabel: "View Options",
      sections: [
        {
          id: "sec_main",
          title: "How can we help?",
          rows: [
            { id: "b_products",  title: "📦 Products",             description: "Explore our product range" },
            { id: "b_services",  title: "🛠️ Services",             description: "What we can do for you" },
            { id: "b_pricing",   title: "💰 Pricing",              description: "Get a custom quote" },
            { id: "b_demo",      title: "📅 Book a Demo",          description: "See Voycell live" },
            { id: "b_support",   title: "🔧 Technical Support",    description: "Report an issue" },
            { id: "b_existing",  title: "👤 Existing Customer",    description: "Account & billing help" },
            { id: "b_sales",     title: "🤝 Talk to Sales",        description: "Speak with our team" },
          ],
        },
      ],
    },
  };

  // ── Remove old nodes W001, WC001, R001 ──────────────────────────────────────
  const removedIds = new Set(["W001", "WC001", "R001"]);
  flow.nodes = flow.nodes.filter(n => !removedIds.has(n.id));
  flow.nodes.push(menuNode);

  // ── Rebuild edges ────────────────────────────────────────────────────────────
  // Remove all edges that touch the old nodes
  flow.edges = flow.edges.filter(e =>
    !removedIds.has(e.source) &&
    !removedIds.has(e.target)
  );

  // Re-wire: replace any edge that pointed TO W001 → now points to MENU001
  // (handles: SP_CTA → W001, FA_ROUTER → W001)
  flow.edges = flow.edges.map(e => {
    if (e.target === "W001") return { ...e, target: MENU_ID };
    return e;
  });

  // Add trigger → menu edge
  flow.edges.push({ id: `e_T001_${MENU_ID}`, source: "T001", target: MENU_ID, sourceHandle: null });

  // Add menu → branch edges
  const menuBranches = [
    { handle: "b_products",  target: "P001"  },
    { handle: "b_services",  target: "SV001" },
    { handle: "b_pricing",   target: "PR001" },
    { handle: "b_demo",      target: "D001"  },
    { handle: "b_support",   target: "SP_Q1" },
    { handle: "b_existing",  target: "EC_Q1" },
    { handle: "b_sales",     target: "SA001" },
  ];
  for (const b of menuBranches) {
    flow.edges.push({
      id: `e_${MENU_ID}_${b.handle}`,
      source: MENU_ID,
      target: b.target,
      sourceHandle: b.handle,
      animated: true,
    });
  }

  flow.markModified("nodes");
  flow.markModified("edges");
  await flow.save();

  console.log("✅ Migration complete.");
  console.log(`  Removed nodes: W001 (text), WC001 (captureInput), R001 (condition)`);
  console.log(`  Added node:    MENU001 (interactiveList, 7 options)`);
  console.log(`  Updated edges: T001→MENU001 + 7 branch edges`);
  console.log(`  Re-routed:     SP_CTA→MENU001, FA_ROUTER→MENU001`);

  await mongoose.disconnect();
}

main().catch(e => { console.error(e); process.exit(1); });
