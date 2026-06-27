/**
 * Meta WhatsApp Flows — Graph API client + Flow JSON generator
 * Graph API version: v20.0
 * Flow JSON schema version: 7.3
 */

const axios  = require("axios");
const FormData = require("form-data");

const META_API = "https://graph.facebook.com/v20.0";

/* ─────────────────────────────────────────────
   FLOW JSON GENERATOR
───────────────────────────────────────────── */

/**
 * Build a Meta WhatsApp Flow JSON from our screen definitions.
 * Supports: static (navigate only) and dynamic (data_exchange) flows.
 *
 * @param {Object[]} screens - array of screen definitions from MetaFlow model
 * @param {boolean}  isDynamic - whether to include data_api_version + routing_model
 * @param {string}   endpointUri - used as the data endpoint (only logged; set via Graph API)
 * @returns {Object} - the Flow JSON object (send as file to Meta)
 */
const DIGIT_WORDS = { '0':'ZERO','1':'ONE','2':'TWO','3':'THREE','4':'FOUR','5':'FIVE','6':'SIX','7':'SEVEN','8':'EIGHT','9':'NINE' };

function sanitizeFlowId(id) {
  return (id || 'SCREEN')
    .replace(/\d/g, (d) => `_${DIGIT_WORDS[d]}`)
    .replace(/[^A-Za-z_]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/, '')
    .toUpperCase();
}

function buildFlowJson(screens, isDynamic = false) {
  const result = {
    version: "7.3",
    screens: screens.map((s) => buildScreenJson(s)),
  };

  if (isDynamic) {
    result.data_api_version = "3.0";
    result.routing_model = buildRoutingModel(screens);
  }

  return result;
}

function buildRoutingModel(screens) {
  const model = {};
  for (const screen of screens) {
    const reachable = new Set();
    for (const comp of screen.components || []) {
      collectNavigationTargets(comp, reachable);
    }
    model[sanitizeFlowId(screen.id)] = Array.from(reachable).map(sanitizeFlowId);
  }
  return model;
}

function collectNavigationTargets(comp, targets) {
  const action = comp.props?.["on-click-action"] || comp.props?.["on-select-action"];
  if (action?.name === "navigate" && action?.next?.name) {
    targets.add(sanitizeFlowId(action.next.name));
  }
  // Recurse into If/Switch children
  if (comp.type === "If" || comp.type === "Switch") {
    for (const child of [...(comp.props?.then || []), ...(comp.props?.else || []), ...Object.values(comp.props?.cases || {}).flat()]) {
      collectNavigationTargets({ props: child }, targets);
    }
  }
}

function buildScreenJson(screen) {
  const screenObj = {
    id: sanitizeFlowId(screen.id),
    layout: {
      type: "SingleColumnLayout",
      children: buildComponents(screen.components || []),
    },
  };

  if (screen.title)        screenObj.title = screen.title;
  if (screen.terminal)     screenObj.terminal = true;
  if (screen.success != null) screenObj.success = screen.success;
  if (screen.refreshOnBack) screenObj.refresh_on_back = true;

  // Dynamic data declarations
  if (screen.dataDeclared && Object.keys(screen.dataDeclared).length > 0) {
    screenObj.data = screen.dataDeclared;
  }

  return screenObj;
}

function sanitizeComponentProps(props) {
  if (!props) return {};
  const p = { ...props };
  // Sanitize navigate target screen IDs
  for (const actionKey of ["on-click-action", "on-select-action"]) {
    if (p[actionKey]?.name === "navigate" && p[actionKey]?.next?.name) {
      p[actionKey] = {
        ...p[actionKey],
        next: { ...p[actionKey].next, name: sanitizeFlowId(p[actionKey].next.name) },
      };
    }
  }
  return p;
}

function buildComponents(components) {
  return (components || []).map((c) => {
    const built = { type: c.type, ...sanitizeComponentProps(c.props) };
    delete built._editorId;
    return built;
  });
}

/* ─────────────────────────────────────────────
   GRAPH API — FLOW MANAGEMENT
───────────────────────────────────────────── */

/**
 * Create a new flow in Meta.
 * Returns the Meta flow ID.
 */
async function createMetaFlow(accessToken, wabaId, name, categories = ["LEAD_GENERATION"], endpointUri = null) {
  const body = { name, categories };
  if (endpointUri) body.endpoint_uri = endpointUri;

  const { data } = await axios.post(
    `${META_API}/${wabaId}/flows`,
    body,
    { headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" } }
  );
  return { id: data.id, validationErrors: data.validation_errors || [] };
}

/**
 * Upload / update the Flow JSON for an existing flow.
 * Meta requires multipart form-data with name="flow.json".
 */
async function uploadFlowJson(accessToken, metaFlowId, flowJsonObject) {
  const fd = new FormData();
  fd.append("asset_type", "FLOW_JSON");
  fd.append("name", "flow.json");
  fd.append(
    "file",
    Buffer.from(JSON.stringify(flowJsonObject, null, 2)),
    { filename: "flow.json", contentType: "application/json" }
  );

  const { data } = await axios.post(
    `${META_API}/${metaFlowId}/assets`,
    fd,
    { headers: { ...fd.getHeaders(), Authorization: `Bearer ${accessToken}` } }
  );
  return { success: data.success, validationErrors: data.validation_errors || [] };
}

/**
 * Update flow metadata (name, categories, endpoint_uri).
 */
async function updateMetaFlowMeta(accessToken, metaFlowId, updates) {
  const { data } = await axios.post(
    `${META_API}/${metaFlowId}`,
    updates,
    { headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" } }
  );
  return data;
}

/**
 * Publish a DRAFT flow. Once published it cannot be edited — only deprecated.
 */
async function publishMetaFlow(accessToken, metaFlowId) {
  const { data } = await axios.post(
    `${META_API}/${metaFlowId}/publish`,
    {},
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  return data;
}

/**
 * Deprecate a PUBLISHED flow.
 */
async function deprecateMetaFlow(accessToken, metaFlowId) {
  const { data } = await axios.post(
    `${META_API}/${metaFlowId}/deprecate`,
    {},
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  return data;
}

/**
 * Delete a DRAFT flow.
 */
async function deleteMetaFlow(accessToken, metaFlowId) {
  const { data } = await axios.delete(
    `${META_API}/${metaFlowId}`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  return data;
}

/**
 * List all flows for a WABA.
 */
async function listMetaFlows(accessToken, wabaId) {
  const { data } = await axios.get(
    `${META_API}/${wabaId}/flows?fields=id,name,status,categories,validation_errors`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  return data.data || [];
}

/**
 * Get a single flow's details from Meta.
 */
async function getMetaFlow(accessToken, metaFlowId) {
  const { data } = await axios.get(
    `${META_API}/${metaFlowId}?fields=id,name,status,categories,validation_errors`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  return data;
}

/**
 * Get a preview URL for a flow.
 * @param {boolean} forceRefresh - true = invalidate cache and get fresh URL
 */
async function getFlowPreviewUrl(accessToken, metaFlowId, forceRefresh = false) {
  const invalidate = forceRefresh ? "true" : "false";
  const { data } = await axios.get(
    `${META_API}/${metaFlowId}?fields=preview.invalidate(${invalidate})`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  return {
    previewUrl: data.preview?.preview_url || null,
    expiresAt: data.preview?.expires_at || null,
  };
}

/**
 * Upload the public RSA key for a WABA (required for dynamic flows).
 * publicKeyPem should be the raw PEM string.
 */
async function uploadPublicKey(accessToken, wabaId, publicKeyPem) {
  const { data } = await axios.post(
    `${META_API}/${wabaId}/whatsapp_business_encryption`,
    { business_public_key: publicKeyPem },
    { headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" } }
  );
  return data;
}

/* ─────────────────────────────────────────────
   SEND FLOW MESSAGE
───────────────────────────────────────────── */

/**
 * Build the interactive flow message payload to send to a user.
 */
function buildFlowMessagePayload(nodeData, flowToken) {
  const {
    metaFlowId, headerText, headerType, bodyText, footerText,
    ctaLabel, isDraft, initialScreen, prefillData,
    isDynamic,
  } = nodeData || {};

  const parameters = {
    flow_message_version: "3",
    flow_token: flowToken || `flow_${Date.now()}`,
    flow_id: metaFlowId,
    flow_cta: ctaLabel || "Open Form",
    flow_action: isDynamic ? "data_exchange" : "navigate",
    mode: isDraft ? "draft" : "published",
  };

  if (!isDynamic && initialScreen) {
    parameters.flow_action_payload = {
      screen: initialScreen,
      ...(prefillData && Object.keys(prefillData).length > 0 ? { data: prefillData } : {}),
    };
  }

  const interactive = {
    type: "flow",
    body: { text: bodyText || "Please fill in the form below." },
    action: { name: "flow", parameters },
  };

  if (headerText) {
    interactive.header = { type: headerType || "text", text: headerText };
  }

  if (footerText) {
    interactive.footer = { text: footerText };
  }

  return { type: "interactive", interactive };
}

module.exports = {
  buildFlowJson,
  buildFlowMessagePayload,
  sanitizeFlowId,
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
};
