const axios = require("axios");
const User = require("../models/userModel");
const WabaTemplate = require("../models/wabaTemplateModel");
const WhatsAppMessage = require("../models/whatsappMessage");
const ConsentRequest = require("../models/consentRequestModel");

const resolveCompanyAdmin = async (user) => {
  if (user.role === "companyAdmin" || user.role === "superadmin") {
    // Reload to ensure externalCallbackUrl is present (checkApiKey select may omit it)
    return User.findById(user._id).lean();
  }
  return User.findById(user.createdByWhichCompanyAdmin).lean();
};

exports.getTemplates = async (req, res) => {
  try {
    const companyAdmin = await resolveCompanyAdmin(req.user);
    if (!companyAdmin) {
      return res.status(400).json({ success: false, message: "Company account not found" });
    }

    const currentWabaId = companyAdmin.whatsappWaba?.wabaId;
    if (!currentWabaId) {
      return res.status(400).json({ success: false, message: "WABA not connected for this account" });
    }

    const templates = await WabaTemplate.find(
      { user: companyAdmin._id, wabaId: currentWabaId, status: "APPROVED" },
      { name: 1, language: 1, category: 1, components: 1, createdAt: 1 }
    ).sort({ name: 1 }).lean();

    const summary = templates.map(t => {
      const bodyComp = t.components.find(c => c.type === "BODY");
      const buttonsComp = t.components.find(c => c.type === "BUTTONS");
      return {
        name: t.name,
        language: t.language,
        category: t.category,
        bodyText: bodyComp?.text || "",
        buttons: buttonsComp?.buttons?.map(b => ({ type: b.type, text: b.text })) || [],
        createdAt: t.createdAt,
      };
    });

    return res.json({ success: true, data: summary });
  } catch (err) {
    console.error("[external:templates]", err.message);
    return res.status(500).json({ success: false, message: err.message });
  }
};

exports.setConfig = async (req, res) => {
  try {
    const companyAdmin = await resolveCompanyAdmin(req.user);
    if (!companyAdmin) {
      return res.status(400).json({ success: false, message: "Company account not found" });
    }
    const { callbackUrl } = req.body;
    if (!callbackUrl) {
      return res.status(400).json({ success: false, message: "callbackUrl is required" });
    }
    await User.findByIdAndUpdate(companyAdmin._id, { externalCallbackUrl: callbackUrl });
    return res.json({ success: true, message: "Config saved", callbackUrl });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

exports.getConfig = async (req, res) => {
  try {
    const companyAdmin = await resolveCompanyAdmin(req.user);
    if (!companyAdmin) {
      return res.status(400).json({ success: false, message: "Company account not found" });
    }
    const user = await User.findById(companyAdmin._id).select("externalCallbackUrl").lean();
    return res.json({ success: true, callbackUrl: user.externalCallbackUrl || null });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

// Meta "components" for an approved template. params.body fills the body
// variables in order; params.headerMediaUrl replaces the template's saved
// header image/video/document for this one message.
const buildComponents = (template, params) => {
  const components = [];

  const header = template.components.find(c => c.type === "HEADER");
  const headerMediaUrl = params.headerMediaUrl || header?.media?.s3Url;
  if (header?.format === "TEXT" && /{{.*?}}/.test(header.text || "") && params.header) {
    components.push({ type: "header", parameters: [{ type: "text", text: params.header }] });
  }
  if (header?.format === "IMAGE" && headerMediaUrl) {
    components.push({ type: "header", parameters: [{ type: "image", image: { link: headerMediaUrl } }] });
  }
  if (header?.format === "VIDEO" && headerMediaUrl) {
    components.push({ type: "header", parameters: [{ type: "video", video: { link: headerMediaUrl } }] });
  }
  if (header?.format === "DOCUMENT" && headerMediaUrl) {
    components.push({ type: "header", parameters: [{ type: "document", document: { link: headerMediaUrl, filename: header.media?.fileName || "file" } }] });
  }

  const body = template.components.find(c => c.type === "BODY");
  if (body && /{{.*?}}/.test(body.text || "")) {
    const namedExamples = body.example?.body_text_named_params || [];
    const isNamed = template.parameter_format?.toUpperCase() === "NAMED" || namedExamples.length > 0;
    if (isNamed && namedExamples.length > 0) {
      components.push({
        type: "body",
        parameters: namedExamples.map((ex, i) => ({
          type: "text",
          parameter_name: ex.param_name,
          text: params.body?.[i] || ""
        }))
      });
    } else if (!isNamed && params.body?.length) {
      components.push({
        type: "body",
        parameters: params.body.map(t => ({ type: "text", text: t }))
      });
    }
  }

  const buttonsComp = template.components.find(c => c.type === "BUTTONS");
  if (buttonsComp?.buttons?.length) {
    buttonsComp.buttons.forEach((btn, index) => {
      if (btn.type === "QUICK_REPLY") {
        components.push({
          type: "button",
          sub_type: "quick_reply",
          index,
          parameters: [{ type: "payload", payload: btn.text }]
        });
      }
    });
  }

  return components;
};

// Sends the template from the company's WABA and saves it to the chat
// history. Returns Meta's message id.
const sendTemplateViaMeta = async (companyAdmin, template, { phone, contactName, params }) => {
  const { phoneNumberId, accessToken } = companyAdmin.whatsappWaba;
  const components = buildComponents(template, params);

  const metaPayload = {
    messaging_product: "whatsapp",
    to: phone,
    type: "template",
    template: {
      name: template.name,
      language: { code: template.language || "en_US" },
      ...(components.length && { components })
    }
  };

  const { data } = await axios.post(
    `https://graph.facebook.com/v19.0/${phoneNumberId}/messages`,
    metaPayload,
    { headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" } }
  );

  const metaMessageId = data.messages?.[0]?.id;

  await WhatsAppMessage.create({
    userId: companyAdmin._id,
    to: phone,
    from: phoneNumberId,
    phoneNumberId,
    senderName: contactName || phone,
    direction: "outgoing",
    messageType: "template",
    conversationId: phone,
    metaMessageId,
    messageTimestamp: new Date(),
    content: {
      template: {
        name: template.name,
        language: template.language,
        components: template.components,
        params,
        resolved: {
          header: params.header || null,
          body: Array.isArray(params.body) ? params.body.join(" ") : null,
          buttons: []
        }
      }
    },
    status: "sent",
    raw: data
  });

  return metaMessageId;
};

exports.sendConsent = async (req, res) => {
  try {
    const {
      phone,
      contactName,
      externalLeadId,
      templateName,
      callbackUrl,
      yesButtonText = "Yes",
      params = {}
    } = req.body;

    if (!phone || !externalLeadId || !templateName) {
      return res.status(400).json({
        success: false,
        message: "phone, externalLeadId, templateName are required"
      });
    }

    const companyAdmin = await resolveCompanyAdmin(req.user);
    if (!companyAdmin?.whatsappWaba) {
      return res.status(400).json({ success: false, message: "WABA not connected for this account" });
    }

    const resolvedCallbackUrl = callbackUrl || companyAdmin.externalCallbackUrl;
    if (!resolvedCallbackUrl) {
      return res.status(400).json({
        success: false,
        message: "callbackUrl required — either pass in request body or set via POST /api/external/config"
      });
    }

    const template = await WabaTemplate.findOne({
      user: companyAdmin._id,
      name: templateName,
      status: "APPROVED"
    });
    if (!template) {
      return res.status(404).json({
        success: false,
        message: `Approved template "${templateName}" not found`
      });
    }

    const metaMessageId = await sendTemplateViaMeta(companyAdmin, template, { phone, contactName, params });

    const consent = await ConsentRequest.create({
      companyAdminId: companyAdmin._id,
      phone,
      externalLeadId,
      templateName,
      callbackUrl: resolvedCallbackUrl,
      yesButtonText,
      metaMessageId
    });

    return res.status(201).json({
      success: true,
      message: "Consent template sent",
      consentId: consent._id,
      metaMessageId
    });
  } catch (err) {
    console.error("[external:consent:send]", err.response?.data || err.message);
    return res.status(500).json({ success: false, message: err.message });
  }
};

// Plain template send for external CRMs (welcome messages etc.) — no
// consent tracking or callback. Same body as /consent/send minus the
// consent fields; params.headerMediaUrl sends a per-message header image.
exports.sendTemplate = async (req, res) => {
  try {
    const { phone, contactName, templateName, params = {} } = req.body;

    if (!phone || !templateName) {
      return res.status(400).json({ success: false, message: "phone, templateName are required" });
    }

    const companyAdmin = await resolveCompanyAdmin(req.user);
    if (!companyAdmin?.whatsappWaba) {
      return res.status(400).json({ success: false, message: "WABA not connected for this account" });
    }

    const template = await WabaTemplate.findOne({
      user: companyAdmin._id,
      name: templateName,
      status: "APPROVED"
    });
    if (!template) {
      return res.status(404).json({
        success: false,
        message: `Approved template "${templateName}" not found`
      });
    }

    const metaMessageId = await sendTemplateViaMeta(companyAdmin, template, { phone, contactName, params });

    return res.status(201).json({ success: true, message: "Template sent", metaMessageId });
  } catch (err) {
    console.error("[external:template:send]", err.response?.data || err.message);
    return res.status(500).json({ success: false, message: err.message });
  }
};
