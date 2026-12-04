/**
 * Deduplicate tags on all leads and contacts.
 * Keeps the first occurrence of each tag_id; removes subsequent duplicates.
 *
 * Run: cd voycellcallcenter-backend && node scripts/dedup-tags.js
 */
require("dotenv").config({ path: require("path").join(__dirname, "../.env") });
const mongoose = require("mongoose");
const Contact = require("../models/contactModel");
const Lead = require("../models/leadModel");

async function dedupCollection(Model, label) {
  const cursor = Model.find({ "tags.1": { $exists: true } }).cursor();
  let fixed = 0;

  for await (const doc of cursor) {
    const seen = new Set();
    const deduped = [];
    for (const t of doc.tags) {
      const key = t.tag_id ? t.tag_id.toString() : t.tag;
      if (!seen.has(key)) {
        seen.add(key);
        deduped.push(t);
      }
    }
    if (deduped.length < doc.tags.length) {
      doc.tags = deduped;
      await doc.save();
      console.log(`  ${label} ${doc._id}: removed ${doc.tags.length - deduped.length + (doc.tags.length - deduped.length)} duplicate(s) — kept ${deduped.length} tag(s)`);
      fixed++;
    }
  }
  return fixed;
}

async function main() {
  await mongoose.connect(process.env.MONGO_URL);
  console.log("Connected. Starting deduplication...\n");

  const contactsFixed = await dedupCollection(Contact, "Contact");
  const leadsFixed = await dedupCollection(Lead, "Lead");

  console.log(`\nDone. Fixed ${contactsFixed} contact(s) and ${leadsFixed} lead(s).`);
  await mongoose.disconnect();
}

main().catch(e => { console.error(e); process.exit(1); });
