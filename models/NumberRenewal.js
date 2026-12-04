const { Schema, model } = require("mongoose");

// Monthly renewal state for one phone number owned by one company.
// Covers both sources: numbers bought in the app (DIDAssignment) and numbers
// the superadmin added as PBX extensions (User.assignedExtensions).
const numberRenewalSchema = new Schema(
  {
    companyAdminId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    number:         { type: String, required: true }, // digits only
    source:         { type: String, enum: ["purchased", "pbx"], required: true },

    // Renewal day comes from this date (same day every month).
    // didlogic = DIDLogic "Paid until" date; local = purchase / added date we store.
    anchorAt:     { type: Date, required: true },
    anchorSource: { type: String, enum: ["didlogic", "local"], required: true },

    // End of the period the company has paid for (= the renewal date).
    paidUntil: { type: Date, default: null },
    // When the charge runs: paidUntil for local numbers, 12 hours before paidUntil for
    // DIDLogic numbers (so the company pays before DIDLogic charges us).
    nextRenewalAt: { type: Date, required: true, index: true },

    // active   = renews normally (releaseRequestedAt set = "releasing": no renewal, removed at nextRenewalAt)
    // stopped  = renewal payment failed; outgoing calls on this number are blocked until paid
    // released = number taken off the company (released by the company, or not paid within the
    //            grace period) and cancelled on DIDLogic (cancel* fields while that is retried);
    //            kept as history
    // waiting_removal = final, BLOCKED: a non-DIDLogic number whose paid time ended after a release
    //            (or unpaid past the grace period). Calls blocked, no charges, no Pay now / Keep —
    //            until the superadmin removes it from the company by hand
    status:    { type: String, enum: ["active", "stopped", "released", "waiting_removal"], default: "active", index: true },
    stoppedAt: { type: Date, default: null },
    releasedAt: { type: Date, default: null },
    lastError: { type: String, default: "" },

    lastRenewedAt:     { type: Date, default: null },
    lastAttemptAt:     { type: Date, default: null }, // last charge try (stopped numbers retry a day later)
    // DIDLogic numbers: after we charge, DIDLogic renews at the old "Paid until" and gives a
    // new one. Until we have seen it, this holds the OLD paid-until date and paidUntil is only
    // an estimate. didlogicCheckAt = when to look at DIDLogic again.
    awaitingDidlogicAfter: { type: Date, default: null },
    didlogicCheckAt:       { type: Date, default: null },
    // Time of this record's one-time EventBridge schedule (null = none booked)
    scheduledFor:      { type: Date, default: null },
    lastChargeAmount:  { type: Number, default: 0 },
    lastChargeMethod:  { type: String, default: "" }, // credits | card | test_account | free

    // nextRenewalAt value we already sent the 5-day warning for (prevents repeats)
    warnedForRenewalAt: { type: Date, default: null },
    // Header warning the company closed with ✕ ("upcoming:<date>" / "stopped:<date>").
    // A new renewal date or a new stop makes a new key, so that warning shows again.
    alertDismissedKey:  { type: String, default: "" },
    // Green "renewed" banner closed with ✕ ("renewed:<lastRenewedAt>"); the next renewal shows again
    renewedDismissedKey: { type: String, default: "" },

    // Number release (company pressed "Release"). releaseRequestedAt set + status active = releasing.
    releaseRequestedAt: { type: Date, default: null },
    releaseFeeAmount:   { type: Number, default: 0 },
    releaseFeeMethod:   { type: String, enum: ["", "credits", "card"], default: "" },
    // DIDLogic cancel retries after removal
    cancelPending:   { type: Boolean, default: false },
    cancelAttempts:  { type: Number, default: 0 },
    cancelNextAt:    { type: Date, default: null },
    cancelLastError: { type: String, default: "" },

    // Lock so the daily job and "Pay now" never charge the same renewal twice
    processing:   { type: Boolean, default: false },
    processingAt: { type: Date, default: null },
  },
  { timestamps: true }
);

numberRenewalSchema.index({ companyAdminId: 1, number: 1 }, { unique: true });

module.exports = model("NumberRenewal", numberRenewalSchema);
