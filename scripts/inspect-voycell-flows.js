require("dotenv").config({ path: require("path").join(__dirname, "../.env") });
const mongoose = require("mongoose");

const FLOW_ID = "6a3e2e9b1e2e1511fee8476c";

async function main() {
  await mongoose.connect(process.env.MONGO_URL);
  const WabaFlow = require("../models/WabaFlow.js");

  const flow = await WabaFlow.findById(FLOW_ID).lean();
  console.log("\nCaptureInput nodes and their configured fields:\n");
  for (const n of flow.nodes) {
    if (n.type === "captureInput") {
      console.log(`  ${n.id.padEnd(12)} field="${n.data?.field || "(none)"}"  varName="${n.data?.varName || ""}"`);
    }
  }
  await mongoose.disconnect();
}

main().catch(e => { console.error(e); process.exit(1); });
