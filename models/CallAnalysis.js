const { Schema, model, Types } = require("mongoose");

const conversationTurnSchema = new Schema(
  {
    speaker: { type: String, enum: ["Agent", "Customer"], required: true },
    text: { type: String, required: true },
    timestampSeconds: { type: Number, default: 0 },
  },
  { _id: false }
);

const callAnalysisSchema = new Schema(
  {
    callHistoryId: { type: Types.ObjectId, ref: "CallHistory", required: true, unique: true },
    companyId: { type: Types.ObjectId, required: true },
    status: {
      type: String,
      enum: ["pending", "processing", "completed", "failed"],
      default: "pending",
    },
    transcript: String,
    language: String,
    conversation: [conversationTurnSchema],
    summary: String,
    sentiment: {
      overall: { type: String, enum: ["positive", "neutral", "negative", "mixed"] },
      agentTone: String,
      customerTone: String,
      customerEmotion: String,
    },
    tags: [String],
    agentScore: {
      overall: Number,
      greetedProperly: Boolean,
      closedProperly: Boolean,
      interruptedCustomer: Boolean,
      talkTimeRatioPercent: Number,
      scriptComplianceScore: Number,
      notes: String,
    },
    issueResolved: Boolean,
    escalationFlag: Boolean,
    actionItems: [String],
    analyzedAt: Date,
    error: String,
  },
  { timestamps: true }
);

module.exports = model("CallAnalysis", callAnalysisSchema);
