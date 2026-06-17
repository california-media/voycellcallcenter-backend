const mongoose = require("mongoose");

const CATEGORIES = [
  "SIGN_UP", "SIGN_IN", "APPOINTMENT_BOOKING", "LEAD_GENERATION",
  "CONTACT_US", "CUSTOMER_SUPPORT", "SURVEY", "OTHER",
];

const componentSchema = new mongoose.Schema({
  id:    { type: String, required: true },
  type:  { type: String, required: true }, // TextInput, TextArea, DatePicker, Dropdown, etc.
  props: { type: mongoose.Schema.Types.Mixed, default: {} },
}, { _id: false });

const screenSchema = new mongoose.Schema({
  id:             { type: String, required: true },
  title:          { type: String, default: "" },
  terminal:       { type: Boolean, default: false },
  success:        { type: Boolean, default: true },
  refreshOnBack:  { type: Boolean, default: false },
  // Dynamic screen data declarations (for data exchange flows)
  dataDeclared:   { type: mongoose.Schema.Types.Mixed, default: {} },
  components:     { type: [componentSchema], default: [] },
}, { _id: false });

const fieldMappingSchema = new mongoose.Schema({
  screenId:      { type: String, required: true },
  componentName: { type: String, required: true }, // the `name` attr of the input component
  contactField:  { type: String, required: true }, // 'firstname', 'email', 'phone', etc.
}, { _id: false });

const MetaFlowSchema = new mongoose.Schema({
  companyAdmin: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User",
    required: true,
    index: true,
  },
  name:          { type: String, required: true },
  description:   { type: String, default: "" },
  category:      { type: String, enum: CATEGORIES, default: "LEAD_GENERATION" },

  // Meta-assigned after creation via Graph API
  metaFlowId:    { type: String, default: null },
  metaStatus:    {
    type: String,
    enum: ["LOCAL", "DRAFT", "PUBLISHED", "DEPRECATED", "BLOCKED", "THROTTLED"],
    default: "LOCAL",
  },

  // Dynamic vs static
  isDynamic:     { type: Boolean, default: false },

  // Multi-screen definition
  screens:       { type: [screenSchema], default: [] },

  // Field → contact mapping (for nfm_reply handling)
  fieldMappings: { type: [fieldMappingSchema], default: [] },

  // Cached preview URL from Meta
  previewUrl:       { type: String, default: null },
  previewExpiresAt: { type: Date, default: null },
}, { timestamps: true });

module.exports = mongoose.model("MetaFlow", MetaFlowSchema);
