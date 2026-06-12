/**
 * backfill-lead-contact-id.js
 *
 * Backfills contact_id = _id for all Lead documents where contact_id is missing/null.
 * Fixes leads created by WhatsApp automation before June 2026.
 *
 * Run from the backend folder:
 *   node scripts/backfill-lead-contact-id.js
 */

require("dotenv").config();
const mongoose = require("mongoose");

async function run() {
  await mongoose.connect(process.env.MONGO_URL, { serverSelectionTimeoutMS: 10000 });
  console.log("Connected to MongoDB");

  const Lead = mongoose.model(
    "Lead",
    new mongoose.Schema({}, { strict: false, collection: "leads" })
  );

  const result = await Lead.updateMany(
    { contact_id: { $in: [null, undefined, ""] } },
    [{ $set: { contact_id: "$_id" } }]
  );

  console.log(`Updated ${result.modifiedCount} leads (matched ${result.matchedCount})`);
  await mongoose.disconnect();
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
