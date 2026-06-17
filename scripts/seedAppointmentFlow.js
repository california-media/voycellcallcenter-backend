/**
 * Seed: Appointment Booking — WhatsApp Flow
 * Run: node scripts/seedAppointmentFlow.js
 */

require("dotenv").config();
const mongoose = require("mongoose");

const ADMIN_EMAIL = "info@voycell.com";

async function main() {
  await mongoose.connect(process.env.MONGODB_URI || process.env.MONGO_URI || process.env.MONGO_URL);
  console.log("DB connected");

  const User     = require("../models/userModel");
  const MetaFlow = require("../models/MetaFlow");

  const admin = await User.findOne({ email: ADMIN_EMAIL }).lean();
  if (!admin) {
    console.error(`User not found: ${ADMIN_EMAIL}`);
    process.exit(1);
  }
  console.log(`Found admin: ${admin._id}`);

  // Remove existing flow with same name (idempotent)
  await MetaFlow.deleteOne({ companyAdmin: admin._id, name: "Appointment Booking" });

  const flow = await MetaFlow.create({
    companyAdmin: admin._id,
    name: "Appointment Booking",
    description: "Collect visitor details for appointment booking",
    category: "APPOINTMENT_BOOKING",
    isDynamic: false,
    metaStatus: "LOCAL",
    screens: [
      {
        id: "SCREEN_1",
        title: "Book an Appointment",
        terminal: true,
        success: true,
        refreshOnBack: false,
        components: [
          {
            id: "c_heading",
            type: "TextHeading",
            props: { text: "Book an Appointment" },
          },
          {
            id: "c_body",
            type: "TextBody",
            props: { text: "Please fill in your details and we will confirm your slot shortly." },
          },
          {
            id: "c_firstname",
            type: "TextInput",
            props: { name: "first_name", label: "First Name", "input-type": "text", required: true, "helper-text": "Your given name" },
          },
          {
            id: "c_lastname",
            type: "TextInput",
            props: { name: "last_name", label: "Last Name", "input-type": "text", required: true },
          },
          {
            id: "c_email",
            type: "TextInput",
            props: { name: "email", label: "Email Address", "input-type": "email", required: true },
          },
          {
            id: "c_phone",
            type: "TextInput",
            props: { name: "phone", label: "Phone Number", "input-type": "phone", required: true },
          },
          {
            id: "c_country",
            type: "Dropdown",
            props: {
              name: "country",
              label: "Country",
              required: true,
              "data-source": [
                { id: "ae", title: "United Arab Emirates" },
                { id: "us", title: "United States" },
                { id: "gb", title: "United Kingdom" },
                { id: "in", title: "India" },
                { id: "sa", title: "Saudi Arabia" },
                { id: "pk", title: "Pakistan" },
                { id: "eg", title: "Egypt" },
                { id: "bd", title: "Bangladesh" },
                { id: "ph", title: "Philippines" },
                { id: "other", title: "Other" },
              ],
            },
          },
          {
            id: "c_footer",
            type: "Footer",
            props: {
              label: "Book Appointment",
              "on-click-action": {
                name: "complete",
                payload: {
                  first_name: "${form.first_name}",
                  last_name:  "${form.last_name}",
                  email:      "${form.email}",
                  phone:      "${form.phone}",
                  country:    "${form.country}",
                },
              },
            },
          },
        ],
      },
    ],
    fieldMappings: [
      { screenId: "SCREEN_1", componentName: "first_name", contactField: "firstname" },
      { screenId: "SCREEN_1", componentName: "last_name",  contactField: "lastname" },
      { screenId: "SCREEN_1", componentName: "email",      contactField: "email" },
      { screenId: "SCREEN_1", componentName: "phone",      contactField: "phone" },
      { screenId: "SCREEN_1", componentName: "country",    contactField: "country" },
    ],
  });

  console.log(`✅ Flow created: ${flow._id}`);
  console.log(`   Name: ${flow.name}`);
  console.log(`   Screens: ${flow.screens.length}`);
  console.log(`   Field mappings: ${flow.fieldMappings.length}`);
  console.log(`\nNext steps:`);
  console.log(`  1. Go to /whatsapp/meta-flows — flow appears as LOCAL`);
  console.log(`  2. Click "Push to Meta" — uploads to Meta, becomes DRAFT`);
  console.log(`  3. Click "Publish" — makes it live`);
  console.log(`  4. In Automation > add WaFlowNode > select this flow`);

  await mongoose.disconnect();
}

main().catch((e) => { console.error(e); process.exit(1); });
