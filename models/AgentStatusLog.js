const mongoose = require("mongoose");

const AgentStatusLogSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  companyAdminId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  from: { type: String },
  to: { type: String, required: true },
  fromLabel: { type: String }, // names as they were at the time (company statuses can be renamed later)
  toLabel: { type: String },
  at: { type: Date, required: true },
  setBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  reason: { type: String, enum: ["manual", "manager", "auto_offline", "auto_available"], required: true },
});
AgentStatusLogSchema.index({ companyAdminId: 1, at: -1 });
AgentStatusLogSchema.index({ userId: 1, at: -1 });

module.exports = mongoose.models.AgentStatusLog || mongoose.model("AgentStatusLog", AgentStatusLogSchema);
