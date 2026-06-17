const { uploadWhatsAppMediaToS3, deleteWhatsAppMediaFromS3 } = require("../utils/uploadWhatsAppMedia");
const WabaFlow = require("../models/WabaFlow");
const WabaFlowSession = require("../models/WabaFlowSession");
const WabaFlowSubmission = require("../models/WabaFlowSubmission");
const CsatRating = require("../models/CsatRating");
const User = require("../models/userModel");

const getCompanyAdminId = async (userId) => {
  const user = await User.findById(userId).select("role createdByWhichCompanyAdmin");
  if (user.role === "companyAdmin" || user.role === "superadmin") return user._id;
  return user.createdByWhichCompanyAdmin;
};

// GET /api/waba/flows
exports.list = async (req, res) => {
  try {
    const companyAdmin = await getCompanyAdminId(req.user._id);
    const flows = await WabaFlow.find({ companyAdmin }).select("-nodes -edges").sort({ createdAt: -1 });
    res.json({ success: true, data: flows });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// GET /api/waba/flows/:id
exports.get = async (req, res) => {
  try {
    const companyAdmin = await getCompanyAdminId(req.user._id);
    const flow = await WabaFlow.findOne({ _id: req.params.id, companyAdmin });
    if (!flow) return res.status(404).json({ success: false, message: "Not found" });
    res.json({ success: true, data: flow });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// POST /api/waba/flows
exports.create = async (req, res) => {
  try {
    const companyAdmin = await getCompanyAdminId(req.user._id);
    const { name, description, nodes, edges, cancelKeyword, cancelReply } = req.body;
    if (!name) return res.status(400).json({ success: false, message: "name required" });
    const flow = await WabaFlow.create({ companyAdmin, name, description, nodes: nodes || [], edges: edges || [], cancelKeyword: cancelKeyword || "", cancelReply: cancelReply || "" });
    res.status(201).json({ success: true, data: flow });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// PUT /api/waba/flows/:id
exports.update = async (req, res) => {
  try {
    const companyAdmin = await getCompanyAdminId(req.user._id);
    const flow = await WabaFlow.findOneAndUpdate(
      { _id: req.params.id, companyAdmin },
      { $set: req.body },
      { new: true, runValidators: true }
    );
    if (!flow) return res.status(404).json({ success: false, message: "Not found" });
    res.json({ success: true, data: flow });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// DELETE /api/waba/flows/:id
exports.remove = async (req, res) => {
  try {
    const companyAdmin = await getCompanyAdminId(req.user._id);
    const flow = await WabaFlow.findOneAndDelete({ _id: req.params.id, companyAdmin });
    if (!flow) return res.status(404).json({ success: false, message: "Not found" });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// PATCH /api/waba/flows/:id/toggle
exports.toggle = async (req, res) => {
  try {
    const companyAdmin = await getCompanyAdminId(req.user._id);
    const flow = await WabaFlow.findOne({ _id: req.params.id, companyAdmin });
    if (!flow) return res.status(404).json({ success: false, message: "Not found" });
    flow.isActive = !flow.isActive;
    await flow.save();
    res.json({ success: true, data: flow });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// GET /api/waba/flows/:id/submissions
exports.submissions = async (req, res) => {
  try {
    const companyAdmin = await getCompanyAdminId(req.user._id);
    const { page = 1, limit = 20 } = req.query;
    const skip = (page - 1) * limit;
    const [submissions, total] = await Promise.all([
      WabaFlowSubmission.find({ flow: req.params.id, companyAdmin })
        .sort({ createdAt: -1 }).skip(skip).limit(Number(limit)),
      WabaFlowSubmission.countDocuments({ flow: req.params.id, companyAdmin }),
    ]);
    res.json({ success: true, data: submissions, total });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// POST /api/waba/flows/:id/trigger — manually start a flow for a phone number
exports.manualTrigger = async (req, res) => {
  try {
    const companyAdmin = await getCompanyAdminId(req.user._id);
    const flow = await WabaFlow.findOne({ _id: req.params.id, companyAdmin, isActive: true });
    if (!flow) return res.status(404).json({ success: false, message: "Flow not found or inactive" });

    // Only flows with a manual trigger node can be started this way
    const triggerNode = flow.nodes.find((n) => n.type === "trigger");
    if (!triggerNode) return res.status(400).json({ success: false, message: "Flow has no trigger node" });
    if (triggerNode.data?.triggerType !== "manual") {
      return res.status(400).json({ success: false, message: "This flow does not have a manual trigger" });
    }

    const { phone } = req.body;
    if (!phone) return res.status(400).json({ success: false, message: "phone required" });

    const { startFlowSession } = require("../services/wabaFlowEngine");
    const session = await startFlowSession(flow, companyAdmin, phone);

    res.json({ success: true, message: "Flow started", session });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// POST /api/waba/automation/upload-media
exports.uploadMedia = async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, message: "No file provided" });
    const { mediaType = "image" } = req.body;
    const url = await uploadWhatsAppMediaToS3({
      userId: req.user._id.toString(),
      messageType: mediaType,
      buffer: req.file.buffer,
      mimeType: req.file.mimetype,
      originalName: req.file.originalname,
    });
    res.json({ success: true, url });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

exports.deleteMedia = async (req, res) => {
  try {
    const { url } = req.body;
    if (!url) return res.status(400).json({ success: false, message: "url is required" });
    await deleteWhatsAppMediaFromS3(url);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// GET /api/waba/automation/flows/:id/csat — list CSAT ratings for a flow
exports.csatList = async (req, res) => {
  try {
    const companyAdmin = await getCompanyAdminId(req.user._id);
    const { page = 1, limit = 20 } = req.query;
    const skip = (page - 1) * limit;
    const [ratings, total] = await Promise.all([
      CsatRating.find({ flowId: req.params.id, companyAdmin })
        .sort({ createdAt: -1 }).skip(skip).limit(Number(limit)),
      CsatRating.countDocuments({ flowId: req.params.id, companyAdmin }),
    ]);
    // Compute average
    const avg = ratings.length ? (ratings.reduce((s, r) => s + r.rating, 0) / ratings.length).toFixed(2) : null;
    res.json({ success: true, data: ratings, total, average: avg });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// GET /api/waba/automation/csat — all CSAT ratings across all flows
exports.csatAll = async (req, res) => {
  try {
    const companyAdmin = await getCompanyAdminId(req.user._id);
    const { page = 1, limit = 50 } = req.query;
    const skip = (page - 1) * limit;
    const [ratings, total] = await Promise.all([
      CsatRating.find({ companyAdmin }).sort({ createdAt: -1 }).skip(skip).limit(Number(limit)),
      CsatRating.countDocuments({ companyAdmin }),
    ]);
    res.json({ success: true, data: ratings, total });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};
