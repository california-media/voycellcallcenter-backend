const mongoose = require("mongoose");

const CsatRatingSchema = new mongoose.Schema({
  companyAdmin: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
  flowId:       { type: mongoose.Schema.Types.ObjectId, ref: "WabaFlow", required: true },
  flowName:     { type: String },
  sessionId:    { type: mongoose.Schema.Types.ObjectId, ref: "WabaFlowSession" },
  contactPhone: { type: String, required: true },
  rating:       { type: Number, min: 1, max: 5, required: true },
}, { timestamps: true });

module.exports = mongoose.model("CsatRating", CsatRatingSchema);
