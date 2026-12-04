/**
 * Backfill: give existing credit-paid phone-number charges an invoice number.
 *
 * New charges get one automatically (DIDTransaction pre-save hook). This fixes rows
 * created before that — e.g. monthly renewals paid by credits that show "—" in
 * Billing History. Numbers are assigned oldest-first: NUM-YYYYMM-0001, …
 *
 * Skips: card payments (they have a Stripe invoice number), failed charges,
 * $0 rows (test accounts), refunds.
 *
 * Dry run (default — changes nothing):
 *   node voycellcallcenter-backend/scripts/backfill-number-invoice-numbers.js
 * Apply:
 *   node voycellcallcenter-backend/scripts/backfill-number-invoice-numbers.js --apply
 */
require("dotenv").config({ path: require("path").join(__dirname, "../.env") });
const mongoose = require("mongoose");

const APPLY = process.argv.includes("--apply");

async function main() {
  await mongoose.connect(process.env.MONGO_URL);
  const DIDTransaction = require("../models/DIDTransaction");

  const rows = await DIDTransaction.find({
    type: { $in: ["number_purchase", "monthly_renewal"] },
    status: "completed",
    amount: { $gt: 0 },
    $and: [
      { $or: [{ invoiceNumber: null }, { invoiceNumber: { $exists: false } }] },
      { $or: [{ invoiceId: null }, { invoiceId: { $exists: false } }] },
    ],
    // Older card-paid rows have no invoiceId but are matched to their Stripe invoice by description
    description: { $not: /paid by card/i },
  }).sort({ createdAt: 1 });

  console.log(`${rows.length} credit-paid charge(s) without an invoice number${APPLY ? "" : " (dry run)"}\n`);

  for (const t of rows) {
    const label = `${t.createdAt.toISOString().slice(0, 16)}  ${t.type.padEnd(16)} $${Number(t.amount).toFixed(2).padStart(7)}  +${t.number || "?"}`;
    if (!APPLY) {
      console.log(`  would number  ${label}`);
      continue;
    }
    const invoiceNumber = await DIDTransaction.nextNumberInvoiceNumber(t.createdAt);
    await DIDTransaction.updateOne({ _id: t._id, invoiceNumber: t.invoiceNumber ?? null }, { $set: { invoiceNumber } });
    console.log(`  ${invoiceNumber}  ${label}`);
  }

  await mongoose.disconnect();
  if (!APPLY && rows.length) console.log("\nRe-run with --apply to write these numbers.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
