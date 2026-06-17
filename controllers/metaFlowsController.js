/**
 * Meta WhatsApp Flows Controller
 * Handles CRUD for flow definitions + the encrypted data exchange endpoint.
 */

const User     = require("../models/userModel");
const MetaFlow = require("../models/MetaFlow");
const {
  buildFlowJson,
  createMetaFlow,
  uploadFlowJson,
  updateMetaFlowMeta,
  publishMetaFlow,
  deprecateMetaFlow,
  deleteMetaFlow,
  listMetaFlows,
  getMetaFlow,
  getFlowPreviewUrl,
  uploadPublicKey,
} = require("../services/metaFlowsApi");
const {
  decryptFlowRequest,
  encryptFlowResponse,
  generateRsaKeyPair,
  getPrivateKeyPem,
} = require("../services/wabaFlowEncryption");

/* ─────────────────────────────────────────────
   HELPERS
───────────────────────────────────────────── */
async function getWabaCredentials(userId) {
  const user = await User.findById(userId).select("whatsappWaba").lean();
  return user?.whatsappWaba || {};
}

/* ─────────────────────────────────────────────
   CREATE FLOW
   POST /api/meta-flows
───────────────────────────────────────────── */
exports.createFlow = async (req, res) => {
  try {
    const { name, description, category, isDynamic, screens, fieldMappings } = req.body;
    const userId = req.user._id;
    const { accessToken, wabaId } = await getWabaCredentials(userId);

    // 1. Save locally first
    const metaFlow = await MetaFlow.create({
      companyAdmin: userId,
      name: name || "Untitled Flow",
      description: description || "",
      category: category || "LEAD_GENERATION",
      isDynamic: !!isDynamic,
      screens: screens || [],
      fieldMappings: fieldMappings || [],
    });

    // 2. Create on Meta (if WABA connected)
    if (accessToken && wabaId && screens && screens.length > 0) {
      try {
        const endpointUri = isDynamic
          ? `${process.env.INTERNAL_API_BASE || "https://nf6fp9tcn6.execute-api.eu-north-1.amazonaws.com"}/api/meta-flows/endpoint`
          : undefined;

        const { id: metaId, validationErrors } = await createMetaFlow(
          accessToken, wabaId, name, [category || "LEAD_GENERATION"], endpointUri
        );

        // 3. Upload the flow JSON
        const flowJson = buildFlowJson(screens, !!isDynamic);
        const uploadResult = await uploadFlowJson(accessToken, metaId, flowJson);

        metaFlow.metaFlowId = metaId;
        metaFlow.metaStatus = "DRAFT";
        await metaFlow.save();

        return res.json({
          data: metaFlow,
          metaCreated: true,
          validationErrors: [...validationErrors, ...(uploadResult.validationErrors || [])],
        });
      } catch (metaErr) {
        console.error("[metaFlows] Meta create failed:", metaErr.response?.data || metaErr.message);
        return res.json({
          data: metaFlow,
          metaCreated: false,
          metaError: metaErr.response?.data?.error?.message || metaErr.message,
        });
      }
    }

    res.json({ data: metaFlow, metaCreated: false });
  } catch (err) {
    console.error("[metaFlows] createFlow error:", err.message);
    res.status(500).json({ message: err.message });
  }
};

/* ─────────────────────────────────────────────
   LIST FLOWS
   GET /api/meta-flows
───────────────────────────────────────────── */
exports.listFlows = async (req, res) => {
  try {
    const userId = req.user._id;
    const flows = await MetaFlow.find({ companyAdmin: userId }).sort({ createdAt: -1 }).lean();

    // Optionally sync statuses from Meta
    const { accessToken, wabaId } = await getWabaCredentials(userId);
    if (accessToken && wabaId) {
      try {
        const metaFlows = await listMetaFlows(accessToken, wabaId);
        const metaMap = {};
        for (const mf of metaFlows) metaMap[mf.id] = mf;

        for (const flow of flows) {
          if (flow.metaFlowId && metaMap[flow.metaFlowId]) {
            const mf = metaMap[flow.metaFlowId];
            if (flow.metaStatus !== mf.status) {
              await MetaFlow.updateOne({ _id: flow._id }, { $set: { metaStatus: mf.status } });
              flow.metaStatus = mf.status;
            }
          }
        }
      } catch (_) { /* non-fatal */ }
    }

    res.json({ data: flows });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

/* ─────────────────────────────────────────────
   GET SINGLE FLOW
   GET /api/meta-flows/:id
───────────────────────────────────────────── */
exports.getFlow = async (req, res) => {
  try {
    const flow = await MetaFlow.findOne({ _id: req.params.id, companyAdmin: req.user._id });
    if (!flow) return res.status(404).json({ message: "Flow not found" });
    res.json({ data: flow });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

/* ─────────────────────────────────────────────
   UPDATE FLOW
   PUT /api/meta-flows/:id
───────────────────────────────────────────── */
exports.updateFlow = async (req, res) => {
  try {
    const userId = req.user._id;
    const flow = await MetaFlow.findOne({ _id: req.params.id, companyAdmin: userId });
    if (!flow) return res.status(404).json({ message: "Flow not found" });

    const wasPublished = flow.metaStatus === "PUBLISHED";

    const { name, description, category, isDynamic, screens, fieldMappings } = req.body;

    if (name)             flow.name = name;
    if (description != null) flow.description = description;
    if (category)         flow.category = category;
    if (isDynamic != null) flow.isDynamic = isDynamic;
    if (screens)          flow.screens = screens;
    if (fieldMappings)    flow.fieldMappings = fieldMappings;

    await flow.save();

    // Re-upload JSON to Meta if we have a meta flow ID
    const { accessToken } = await getWabaCredentials(userId);
    let validationErrors = [];
    if (accessToken && flow.metaFlowId && flow.screens.length > 0) {
      try {
        const flowJson = buildFlowJson(flow.screens, flow.isDynamic);
        const result = await uploadFlowJson(accessToken, flow.metaFlowId, flowJson);
        validationErrors = result.validationErrors || [];
        // Editing a published flow reverts it to DRAFT on Meta — sync the status
        if (wasPublished) {
          try {
            const metaFlow = await getMetaFlow(accessToken, flow.metaFlowId);
            flow.metaStatus = metaFlow.status || "DRAFT";
            await flow.save();
          } catch (_) {
            flow.metaStatus = "DRAFT";
            await flow.save();
          }
        }
      } catch (uploadErr) {
        console.error("[metaFlows] re-upload error:", uploadErr.response?.data || uploadErr.message);
        return res.json({ data: flow, uploadError: uploadErr.response?.data?.error?.message || uploadErr.message, validationErrors });
      }
    }

    res.json({ data: flow, validationErrors, revertedToDraft: wasPublished });
  } catch (err) {
    console.error("[metaFlows] updateFlow error:", err.message);
    res.status(500).json({ message: err.message });
  }
};

/* ─────────────────────────────────────────────
   PUSH TO META (create on Meta if not yet)
   POST /api/meta-flows/:id/push
───────────────────────────────────────────── */
exports.pushToMeta = async (req, res) => {
  try {
    const userId = req.user._id;
    const flow = await MetaFlow.findOne({ _id: req.params.id, companyAdmin: userId });
    if (!flow) return res.status(404).json({ message: "Flow not found" });

    const { accessToken, wabaId } = await getWabaCredentials(userId);
    if (!accessToken || !wabaId) {
      return res.status(400).json({ message: "WhatsApp WABA not connected." });
    }

    let validationErrors = [];

    if (!flow.metaFlowId) {
      // First time — create on Meta
      const endpointUri = flow.isDynamic
        ? `${process.env.INTERNAL_API_BASE || "https://nf6fp9tcn6.execute-api.eu-north-1.amazonaws.com"}/api/meta-flows/endpoint`
        : undefined;

      const { id: metaId, validationErrors: ve1 } = await createMetaFlow(
        accessToken, wabaId, flow.name, [flow.category], endpointUri
      );
      flow.metaFlowId = metaId;
      validationErrors = [...ve1];
    }

    // Upload JSON
    const flowJson = buildFlowJson(flow.screens, flow.isDynamic);
    const { validationErrors: ve2 } = await uploadFlowJson(accessToken, flow.metaFlowId, flowJson);
    validationErrors = [...validationErrors, ...ve2];

    // Sync actual status from Meta (upload may have set flow to BLOCKED if JSON has errors)
    try {
      const metaFlow = await getMetaFlow(accessToken, flow.metaFlowId);
      const actualStatus = metaFlow.status || "DRAFT";
      flow.metaStatus = ["DRAFT","PUBLISHED","DEPRECATED","BLOCKED","THROTTLED"].includes(actualStatus)
        ? actualStatus : "DRAFT";
    } catch (_) {
      flow.metaStatus = validationErrors.length > 0 ? "BLOCKED" : "DRAFT";
    }
    await flow.save();

    res.json({ data: flow, validationErrors });
  } catch (err) {
    console.error("[metaFlows] pushToMeta error:", err.response?.data || err.message);
    res.status(500).json({ message: err.response?.data?.error?.message || err.message });
  }
};

/* ─────────────────────────────────────────────
   PUBLISH FLOW
   POST /api/meta-flows/:id/publish
───────────────────────────────────────────── */
exports.publishFlow = async (req, res) => {
  try {
    const userId = req.user._id;
    const flow = await MetaFlow.findOne({ _id: req.params.id, companyAdmin: userId });
    if (!flow) return res.status(404).json({ message: "Flow not found" });
    if (!flow.metaFlowId) return res.status(400).json({ message: "Flow has not been pushed to Meta yet. Use 'Push to Meta' first." });
    if (flow.metaStatus === "PUBLISHED") return res.status(400).json({ message: "Flow is already published." });

    const { accessToken } = await getWabaCredentials(userId);

    // Sync actual Meta status before publishing to catch BLOCKED flows
    try {
      const metaFlow = await getMetaFlow(accessToken, flow.metaFlowId);
      const actualStatus = metaFlow.status;
      if (actualStatus && actualStatus !== flow.metaStatus) {
        flow.metaStatus = actualStatus;
        await flow.save();
      }
      if (actualStatus === "BLOCKED") {
        const errors = metaFlow.validation_errors || [];
        return res.status(400).json({
          message: `Flow is BLOCKED on Meta due to validation errors. Fix the JSON errors and re-push before publishing.`,
          validationErrors: errors,
        });
      }
    } catch (_) {}

    await publishMetaFlow(accessToken, flow.metaFlowId);

    flow.metaStatus = "PUBLISHED";
    await flow.save();

    res.json({ data: flow });
  } catch (err) {
    const metaErr = err.response?.data?.error;
    console.error("[metaFlows] publishFlow error:", metaErr || err.message);
    const msg = metaErr
      ? `${metaErr.message}${metaErr.code ? ` (code ${metaErr.code})` : ""}`
      : err.message;
    res.status(500).json({ message: msg, metaError: metaErr || null });
  }
};

/* ─────────────────────────────────────────────
   DEPRECATE FLOW
   POST /api/meta-flows/:id/deprecate
───────────────────────────────────────────── */
exports.deprecateFlow = async (req, res) => {
  try {
    const userId = req.user._id;
    const flow = await MetaFlow.findOne({ _id: req.params.id, companyAdmin: userId });
    if (!flow) return res.status(404).json({ message: "Flow not found" });
    if (!flow.metaFlowId) return res.status(400).json({ message: "Flow not on Meta." });

    const { accessToken } = await getWabaCredentials(userId);
    await deprecateMetaFlow(accessToken, flow.metaFlowId);

    flow.metaStatus = "DEPRECATED";
    await flow.save();

    res.json({ data: flow });
  } catch (err) {
    console.error("[metaFlows] deprecateFlow error:", err.response?.data || err.message);
    res.status(500).json({ message: err.response?.data?.error?.message || err.message });
  }
};

/* ─────────────────────────────────────────────
   DELETE FLOW
   DELETE /api/meta-flows/:id
───────────────────────────────────────────── */
exports.deleteFlow = async (req, res) => {
  try {
    const userId = req.user._id;
    const flow = await MetaFlow.findOne({ _id: req.params.id, companyAdmin: userId });
    if (!flow) return res.status(404).json({ message: "Flow not found" });

    if (flow.metaFlowId && flow.metaStatus === "DRAFT") {
      const { accessToken } = await getWabaCredentials(userId);
      try {
        await deleteMetaFlow(accessToken, flow.metaFlowId);
      } catch (delErr) {
        console.warn("[metaFlows] Meta delete failed:", delErr.response?.data?.error?.message);
      }
    } else if (flow.metaStatus === "PUBLISHED") {
      return res.status(400).json({ message: "Published flows cannot be deleted. Deprecate first." });
    }

    await MetaFlow.deleteOne({ _id: flow._id });
    res.json({ success: true });
  } catch (err) {
    console.error("[metaFlows] deleteFlow error:", err.message);
    res.status(500).json({ message: err.message });
  }
};

/* ─────────────────────────────────────────────
   GET PREVIEW URL
   GET /api/meta-flows/:id/preview
───────────────────────────────────────────── */
exports.getPreview = async (req, res) => {
  try {
    const userId = req.user._id;
    const flow = await MetaFlow.findOne({ _id: req.params.id, companyAdmin: userId });
    if (!flow) return res.status(404).json({ message: "Flow not found" });
    if (!flow.metaFlowId) return res.status(400).json({ message: "Flow not on Meta yet." });

    const { accessToken } = await getWabaCredentials(userId);
    const forceRefresh = req.query.refresh === "true";

    const { previewUrl, expiresAt } = await getFlowPreviewUrl(accessToken, flow.metaFlowId, forceRefresh);

    flow.previewUrl = previewUrl;
    flow.previewExpiresAt = expiresAt ? new Date(expiresAt) : null;
    await flow.save();

    res.json({ previewUrl, expiresAt });
  } catch (err) {
    console.error("[metaFlows] getPreview error:", err.response?.data || err.message);
    res.status(500).json({ message: err.response?.data?.error?.message || err.message });
  }
};

/* ─────────────────────────────────────────────
   IMPORT FLOW
   POST /api/meta-flows/import
───────────────────────────────────────────── */
const VALID_CATEGORIES = [
  "SIGN_UP","SIGN_IN","APPOINTMENT_BOOKING","LEAD_GENERATION",
  "CONTACT_US","CUSTOMER_SUPPORT","SURVEY","OTHER",
];

exports.importFlow = async (req, res) => {
  try {
    const userId = req.user._id;
    const { name, description, category, isDynamic, screens, fieldMappings } = req.body;

    if (!name || typeof name !== "string" || !name.trim()) {
      return res.status(400).json({ message: "Flow name is required." });
    }
    if (!Array.isArray(screens) || screens.length === 0) {
      return res.status(400).json({ message: "Flow must have at least one screen." });
    }

    const flow = await MetaFlow.create({
      companyAdmin: userId,
      name: name.trim(),
      description: description || "",
      category: VALID_CATEGORIES.includes(category) ? category : "LEAD_GENERATION",
      isDynamic: !!isDynamic,
      screens,
      fieldMappings: Array.isArray(fieldMappings) ? fieldMappings : [],
      metaStatus: "LOCAL",
    });

    res.status(201).json({ data: flow });
  } catch (err) {
    console.error("[metaFlows] importFlow error:", err.message);
    res.status(500).json({ message: err.message });
  }
};

/* ─────────────────────────────────────────────
   UPLOAD PUBLIC KEY (for dynamic flows)
   POST /api/meta-flows/keys/upload-public
───────────────────────────────────────────── */
exports.uploadPublicKey = async (req, res) => {
  try {
    const { publicKeyPem } = req.body;
    if (!publicKeyPem) return res.status(400).json({ message: "publicKeyPem required." });

    const { accessToken, wabaId } = await getWabaCredentials(req.user._id);
    if (!accessToken || !wabaId) return res.status(400).json({ message: "WABA not connected." });

    const result = await uploadPublicKey(accessToken, wabaId, publicKeyPem);
    res.json({ success: true, result });
  } catch (err) {
    console.error("[metaFlows] uploadPublicKey error:", err.response?.data || err.message);
    res.status(500).json({ message: err.response?.data?.error?.message || err.message });
  }
};

/* ─────────────────────────────────────────────
   GENERATE RSA KEY PAIR
   POST /api/meta-flows/keys/generate
───────────────────────────────────────────── */
exports.generateKeys = async (req, res) => {
  try {
    const { publicKey, privateKey } = generateRsaKeyPair();
    res.json({ publicKey, privateKey });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

/* ─────────────────────────────────────────────
   DATA EXCHANGE ENDPOINT
   POST /api/meta-flows/endpoint
   — receives encrypted requests from Meta for dynamic flows
───────────────────────────────────────────── */
exports.dataExchangeEndpoint = async (req, res) => {
  const privatePem = getPrivateKeyPem();

  // Health check (ping) — not encrypted, respond in plain JSON
  if (req.body?.action === "ping" || !req.body?.encrypted_flow_data) {
    return res.status(200).json({ data: { status: "active" }, version: "3.0" });
  }

  if (!privatePem) {
    console.error("[metaFlows] dataExchange: WABA_FLOW_PRIVATE_KEY env var not set");
    return res.status(200).json({ error: "Encryption key not configured" });
  }

  let decryptedBody, aesKey, iv;
  try {
    ({ decryptedBody, aesKey, iv } = decryptFlowRequest(req.body, privatePem));
  } catch (e) {
    console.error("[metaFlows] decryption failed:", e.message);
    return res.status(200).json({ error: "Decryption failed" });
  }

  const { action, screen, data: flowData, flow_token, version } = decryptedBody;
  console.log(`[metaFlows] dataExchange action=${action} screen=${screen} token=${flow_token}`);

  let responseBody;

  try {
    // Look up the MetaFlow by flow_token (which we set to `${sessionId}_${nodeId}`)
    // For INIT, return the first screen's data (override with live data if needed)
    if (action === "ping") {
      responseBody = { data: { status: "active" }, version: "3.0" };
    } else if (action === "INIT") {
      // Return initial screen data
      responseBody = await buildInitResponse(flow_token, flowData);
    } else if (action === "data_exchange") {
      responseBody = await buildDataExchangeResponse(screen, flowData, flow_token);
    } else if (action === "BACK") {
      // User went back — return same screen with empty data refresh
      responseBody = { version: "3.0", screen: screen || "SCREEN_1", data: {} };
    } else {
      responseBody = { version: "3.0", screen: screen || "SCREEN_1", data: {} };
    }
  } catch (handlerErr) {
    console.error("[metaFlows] handler error:", handlerErr.message);
    responseBody = { version: "3.0", screen: screen || "SCREEN_1", data: { error_message: "An error occurred. Please try again." } };
  }

  const encrypted = encryptFlowResponse(responseBody, aesKey, iv);
  res.status(200).json({ encrypted_response: encrypted });
};

/* ─────────────────────────────────────────────
   DYNAMIC RESPONSE BUILDERS
   Extend these for custom server-driven flows
───────────────────────────────────────────── */
async function buildInitResponse(flowToken, data) {
  return {
    version: "3.0",
    screen: "SCREEN_1",
    data: data || {},
  };
}

async function buildDataExchangeResponse(screen, data, flowToken) {
  // Default: advance to next screen or complete
  // Customize per flow by matching flow_token / screen
  return {
    version: "3.0",
    screen: "SUCCESS",
    data: {
      extension_message_response: {
        params: { flow_token: flowToken },
      },
    },
  };
}
