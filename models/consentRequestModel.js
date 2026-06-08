const mongoose = require("mongoose");

const consentRequestSchema = new mongoose.Schema(
  {
    companyAdminId:  { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    phone:           { type: String, required: true, index: true },
    externalLeadId:  { type: String, required: true },
    templateName:    { type: String, required: true },
    callbackUrl:     { type: String, required: true },
    yesButtonText:   { type: String, default: "Yes" },
    status:          { type: String, enum: ["pending", "yes", "no"], default: "pending", index: true },
    buttonText:      { type: String },
    respondedAt:     { type: Date },
    metaMessageId:   { type: String },
  },
  { timestamps: true }
);

consentRequestSchema.index({ companyAdminId: 1, phone: 1, status: 1 });

module.exports = mongoose.model("ConsentRequest", consentRequestSchema);
