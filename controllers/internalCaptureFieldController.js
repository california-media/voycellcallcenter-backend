const mongoose = require("mongoose");
const Contact = require("../models/contactModel");
const Lead = require("../models/leadModel");

exports.captureField = async (req, res) => {
  try {
    const { contact_id, category, field, value, fileName, fileSize, mimeType,
            minLength, maxLength, validationPattern, validationError } = req.body;

    if (!contact_id || !category || !field) {
      return res.status(400).json({ status: "error", message: "contact_id, category and field are required." });
    }

    if (!mongoose.Types.ObjectId.isValid(contact_id)) {
      return res.status(400).json({ status: "error", message: "Invalid contact_id." });
    }

    const Model = category === "lead" ? Lead : Contact;
    const record = await Model.findById(contact_id);

    if (!record) {
      return res.status(404).json({ status: "error", message: "Contact not found." });
    }

    const companyAdminId = record.createdBy;

    // ── email ──
    if (field === "email") {
      const trimmed = (value || "").trim().toLowerCase();
      if (!trimmed || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
        return res.status(400).json({ status: "error", message: "Please send a valid email address." });
      }
      // Same-contact: already saved → no-op success
      const selfExists = (record.emailAddresses || []).some((e) => e.toLowerCase() === trimmed);
      if (selfExists) {
        return res.json({ status: "success", message: "Email already saved." });
      }
      // Cross-contact uniqueness — check both Contact and Lead
      const [crossContact, crossLead] = await Promise.all([
        Contact.findOne({ _id: { $ne: contact_id }, createdBy: companyAdminId, emailAddresses: trimmed }).select("_id").lean(),
        Lead.findOne({ _id: { $ne: contact_id }, createdBy: companyAdminId, emailAddresses: trimmed }).select("_id").lean(),
      ]);
      if (crossContact || crossLead) {
        return res.status(409).json({ status: "error", message: "This email address is already linked to another contact." });
      }
      await Model.updateOne({ _id: contact_id }, { $addToSet: { emailAddresses: trimmed } });
      return res.json({ status: "success", message: "Email saved." });
    }

    // ── phone ──
    if (field === "phone") {
      const digits = (value || "").replace(/\D/g, "");
      if (!digits) {
        return res.status(400).json({ status: "error", message: "Please send a valid phone number." });
      }
      // Same-contact: already saved → no-op success
      const selfExists = (record.phoneNumbers || []).some((p) => p.number === digits || p.number?.replace(/\D/g, "") === digits);
      if (selfExists) {
        return res.json({ status: "success", message: "Phone already saved." });
      }
      // Cross-contact uniqueness — check both Contact and Lead (match last 8 digits for flexibility)
      const tail = digits.slice(-8);
      const [crossContact, crossLead] = await Promise.all([
        Contact.findOne({ _id: { $ne: contact_id }, createdBy: companyAdminId, "phoneNumbers.number": { $regex: tail } }).select("_id").lean(),
        Lead.findOne({ _id: { $ne: contact_id }, createdBy: companyAdminId, "phoneNumbers.number": { $regex: tail } }).select("_id").lean(),
      ]);
      if (crossContact || crossLead) {
        return res.status(409).json({ status: "error", message: "This phone number is already linked to another contact." });
      }
      await Model.updateOne({ _id: contact_id }, { $push: { phoneNumbers: { number: digits } } });
      return res.json({ status: "success", message: "Phone saved." });
    }

    // ── notes → push to tasks[] ──
    if (field === "notes") {
      const trimmed = (value || "").trim();
      if (!trimmed) {
        return res.status(400).json({ status: "error", message: "Note cannot be empty." });
      }
      const newTask = {
        task_id: new mongoose.Types.ObjectId(),
        taskDescription: trimmed,
        taskDueDate: null,
        taskDueTime: null,
        taskIsCompleted: false,
        createdAt: new Date(),
      };
      await Model.updateOne({ _id: contact_id }, { $push: { tasks: newTask } });
      return res.json({ status: "success", message: "Note saved." });
    }

    // ── attachment → push to attachments[] (S3 URL already uploaded) ──
    if (field === "attachment") {
      const url = (value || "").trim();
      if (!url) {
        return res.status(400).json({ status: "error", message: "No attachment URL received." });
      }
      const newAttachment = {
        attachment_id: new mongoose.Types.ObjectId(),
        fileName: fileName || `attachment_${Date.now()}`,
        fileURL: url,
        fileSize: fileSize || 0,
        fileType: mimeType || "",
        description: "Captured via automation",
        uploadedAt: new Date(),
      };
      await Model.updateOne({ _id: contact_id }, { $push: { attachments: newAttachment } });
      return res.json({ status: "success", message: "Attachment saved." });
    }

    // ── simple scalar fields ──
    const ALLOWED_FIELDS = ["firstname", "lastname", "company", "designation", "website", "linkedin", "instagram", "telegram", "twitter", "facebook", "country"];
    console.log(`[captureField][DEBUG] scalar field="${field}" value="${value}" allowed=${ALLOWED_FIELDS.includes(field)} contact_id=${contact_id} category=${category}`);
    if (!ALLOWED_FIELDS.includes(field)) {
      return res.status(400).json({ status: "error", message: `Field "${field}" is not supported.` });
    }
    const trimmed = (value || "").trim();
    if (!trimmed) {
      return res.status(400).json({ status: "error", message: `Value for ${field} cannot be empty.` });
    }
    if (minLength && trimmed.length < Number(minLength)) {
      return res.status(400).json({ status: "error", message: validationError || `Minimum ${minLength} characters required.` });
    }
    if (maxLength && trimmed.length > Number(maxLength)) {
      return res.status(400).json({ status: "error", message: validationError || `Maximum ${maxLength} characters allowed.` });
    }
    if (validationPattern) {
      try {
        const regex = new RegExp(validationPattern);
        if (!regex.test(trimmed)) {
          return res.status(400).json({ status: "error", message: validationError || "Input does not match the required format." });
        }
      } catch (e) {
        console.warn("[captureField] invalid validationPattern:", validationPattern);
      }
    }
    console.log(`[captureField][DEBUG] running $set { ${field}: "${trimmed}" } on contact_id=${contact_id}`);
    await Model.updateOne({ _id: contact_id }, { $set: { [field]: trimmed } });
    console.log(`[captureField][DEBUG] $set done — field="${field}" saved`);
    return res.json({ status: "success", message: `${field} saved.` });

  } catch (err) {
    console.error("[captureField] error:", err.message);
    return res.status(500).json({ status: "error", message: "Server error while saving field." });
  }
};
