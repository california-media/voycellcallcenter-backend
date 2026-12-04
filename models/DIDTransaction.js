const { Schema, model } = require("mongoose");

const didTransactionSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    type: {
      type: String,
      enum: ["number_purchase", "monthly_renewal", "number_release_refund", "early_return_fee", "early_return_refund"],
      required: true,
    },
    // In USD, stored positive. The type says the direction: refund types (number_release_refund,
    // early_return_refund) are money back to the company's credits, all other types are charges.
    amount: { type: Number, required: true },
    description: { type: String, default: "" },
    number: { type: String, default: "" },
    countryName: { type: String, default: "" },
    didAssignmentId: { type: Schema.Types.ObjectId, ref: "DIDAssignment", default: null },
    status: { type: String, enum: ["completed", "failed", "refunded"], default: "completed" },
    // Stripe invoice id when paid by card (links this row to its invoice in billing history)
    invoiceId: { type: String, default: null },
    // Our own invoice number for charges paid from credits (card payments use the Stripe invoice number)
    invoiceNumber: { type: String, default: null },
  },
  { timestamps: true }
);

// Credit-paid number charges have no Stripe invoice, so give each one an invoice number
// (NUM-YYYYMM-0001, one running sequence) when it is first saved.
const INVOICED_TYPES = ["number_purchase", "monthly_renewal", "early_return_fee"];

const nextNumberInvoiceNumber = async (date = new Date()) => {
  const Counter = require("./Counter");
  const { seq } = await Counter.findOneAndUpdate(
    { _id: "numberInvoice" },
    { $inc: { seq: 1 } },
    { upsert: true, new: true }
  );
  const ym = `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, "0")}`;
  return `NUM-${ym}-${String(seq).padStart(4, "0")}`;
};

const needsInvoiceNumber = (t) =>
  !t.invoiceNumber &&
  !t.invoiceId &&
  t.status === "completed" &&
  Number(t.amount) > 0 &&
  INVOICED_TYPES.includes(t.type);

didTransactionSchema.pre("save", async function () {
  if (this.isNew && needsInvoiceNumber(this)) {
    this.invoiceNumber = await nextNumberInvoiceNumber();
  }
});

didTransactionSchema.statics.nextNumberInvoiceNumber = nextNumberInvoiceNumber;
didTransactionSchema.statics.needsInvoiceNumber = needsInvoiceNumber;

module.exports = model("DIDTransaction", didTransactionSchema);
