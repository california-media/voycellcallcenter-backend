const { Schema, model } = require("mongoose");

const didLogicSettingsSchema = new Schema(
  {
    key: { type: String, default: "global", unique: true },
    apiToken: { type: String, default: "" },
    isTestMode: { type: Boolean, default: true },
    numberMarginPercent:     { type: Number, default: 0, min: 0, max: 1000 },
    activationMarginPercent: { type: Number, default: 0, min: 0, max: 1000 },
    callMarginPercent:       { type: Number, default: 0, min: 0, max: 1000 },
    // Days a number stays "stopped" (renewal unpaid) before it is taken off the company.
    // null = never release automatically (only stop).
    renewalGraceDays:        { type: Number, default: null, min: 0, max: 365 },
    // Cache of DIDLogic "Paid until" per number (digits → date), refreshed by the
    // renewal job every run. My Numbers reads the cache only.
    paidUntilDates:     { type: Map, of: Date, default: {} },
    paidUntilUpdatedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

module.exports = model("DIDLogicSettings", didLogicSettingsSchema);
