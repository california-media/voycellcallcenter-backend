/**
 * Seeds a test questionnaire automation flow.
 * Run: node scripts/seed-questionnaire-flow.js
 */

const mongoose = require("mongoose");
require("dotenv").config();

const WabaFlow = require("../models/WabaFlow");
const User     = require("../models/userModel");

const COMPANY_ADMIN_EMAIL = "info@voycell.com"; // change if needed

async function main() {
  await mongoose.connect(process.env.MONGO_URL);
  console.log("Connected to MongoDB");

  const admin = await User.findOne({ email: COMPANY_ADMIN_EMAIL, role: "companyAdmin" }).lean();
  if (!admin) {
    console.error("companyAdmin not found:", COMPANY_ADMIN_EMAIL);
    process.exit(1);
  }
  console.log("Admin:", admin.email, admin._id.toString());

  // Remove old seed if exists
  await WabaFlow.deleteOne({ companyAdmin: admin._id, name: "Test Questionnaire Flow" });

  const flow = await WabaFlow.create({
    companyAdmin: admin._id,
    name: "Test Questionnaire Flow",
    isActive: true,
    cancelKeyword: "quit",
    cancelReply: "No problem! You can restart the survey anytime by sending 'survey'.",
    nodes: [
      {
        id: "trigger_q1",
        type: "trigger",
        position: { x: 80, y: 250 },
        data: { triggerType: "keyword", keyword: "survey", matchCriteria: "contains" },
      },
      {
        id: "text_intro",
        type: "text",
        position: { x: 380, y: 250 },
        data: { message: "Welcome! We have a quick 3-question survey. Type 'quit' anytime to exit." },
      },
      {
        id: "questionnaire_q1",
        type: "questionnaire",
        position: { x: 700, y: 250 },
        data: {
          questions: [
            {
              id: "q_name",
              text: "What is your first name?",
              field: "firstname",
              rejectionMessage: "Please send your name as a text message.",
            },
            {
              id: "q_email",
              text: "What is your email address?",
              field: "email",
              rejectionMessage: "That doesn't look like a valid email. Please try again.",
            },
            {
              id: "q_company",
              text: "What company do you work for?",
              field: "company",
              rejectionMessage: "Please send your company name as a text message.",
            },
          ],
        },
      },
      {
        id: "text_thanks",
        type: "text",
        position: { x: 1060, y: 250 },
        data: { message: "Thank you for completing the survey! Our team will reach out soon." },
      },
    ],
    edges: [
      { id: "e1", source: "trigger_q1",       target: "text_intro",       sourceHandle: null },
      { id: "e2", source: "text_intro",        target: "questionnaire_q1", sourceHandle: null },
      { id: "e3", source: "questionnaire_q1",  target: "text_thanks",      sourceHandle: null },
    ],
  });

  console.log("Seeded flow:", flow.name, "| id:", flow._id.toString());
  console.log("Trigger keyword: 'survey'");
  console.log("Cancel keyword:  'quit'");
  console.log("Questions: firstname → email → company");
  process.exit(0);
}

main().catch((e) => { console.error(e.message); process.exit(1); });
