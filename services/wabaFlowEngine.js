/**
 * Waba Flow Engine
 * Executes flow nodes, routes incoming messages, handles timeouts.
 */

const axios = require("axios");
const mongoose = require("mongoose");
const User = require("../models/userModel");
const WabaFlow = require("../models/WabaFlow");
const WabaFlowSession = require("../models/WabaFlowSession");
const MetaFlow = require("../models/MetaFlow");
const { buildFlowMessagePayload, sanitizeFlowId } = require("./metaFlowsApi");
const WabaFlowSubmission = require("../models/WabaFlowSubmission");
const WabaBasicReply = require("../models/WabaBasicReply");
const WhatsAppMessage = require("../models/whatsappMessage");
const Contact = require("../models/contactModel");
const Lead = require("../models/leadModel");
const WsConnection = require("../models/wsConnection");
const { LambdaClient, InvokeCommand } = require("@aws-sdk/client-lambda");

const flowEngineLambdaClient = new LambdaClient({ region: "eu-north-1" });

const pushWsMessageToUser = async (userId, message) => {
  try {
    const connections = await WsConnection.find({ userId });
    if (!connections.length) { console.log("[pushWs] no active connections for userId:", userId); return; }
    await flowEngineLambdaClient.send(new InvokeCommand({
      FunctionName: "waba-webhook",
      InvocationType: "Event",
      Payload: Buffer.from(JSON.stringify({
        type: "outgoing_message",
        connections: connections.map(c => ({ connectionId: c.connectionId })),
        message,
      })),
    }));
    console.log("[pushWs] Lambda invoked for", connections.length, "connection(s)");
  } catch (e) {
    console.error("[pushWs] Lambda invoke error:", e.message);
  }
};

/* ─────────────────────────────────────────────
   SEND A WHATSAPP MESSAGE via Meta API
───────────────────────────────────────────── */
const sendWabaMessage = async (phoneNumberId, accessToken, to, payload) => {
  const { data } = await axios.post(
    `https://graph.facebook.com/v19.0/${phoneNumberId}/messages`,
    { messaging_product: "whatsapp", recipient_type: "individual", to, ...payload },
    { headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" }, timeout: 20000 }
  );
  return data;
};

/* ─────────────────────────────────────────────
   BUILD META API PAYLOAD FROM NODE DATA
───────────────────────────────────────────── */
const buildPayload = (node) => {
  const d = node.data || {};

  switch (node.type) {
    case "text":
      return { type: "text", text: { body: d.message || "" } };

    case "media": {
      const mediaType = d.mediaType || "image";
      return {
        type: mediaType,
        [mediaType]: { link: d.url, ...(d.caption ? { caption: d.caption } : {}) },
      };
    }

    case "interactiveButtons": {
      const interactive = {
        type: d.buttonType === "cta_url" ? "cta_url" : "button",
        body: { text: d.body || " " },
      };
      if (d.headerType === "text" && d.headerText) {
        interactive.header = { type: "text", text: d.headerText };
      }
      if (d.footer) {
        interactive.footer = { text: d.footer };
      }
      if (d.buttonType === "cta_url") {
        interactive.action = {
          name: "cta_url",
          parameters: { display_text: d.ctaLabel || "Learn More", url: d.ctaUrl || "" },
        };
      } else {
        interactive.action = {
          buttons: (d.buttons || []).map((btn) => ({
            type: "reply",
            reply: { id: btn.id, title: btn.label },
          })),
        };
      }
      return { type: "interactive", interactive };
    }

    case "template": {
      console.log(`[buildPayload:template] templateName="${d.templateName}" language="${d.language}" bodyParams=${JSON.stringify(d.bodyParams)} headerType="${d.headerType}" headerMediaUrl="${d.headerMediaUrl}"`);
      if (!d.templateName) { console.warn("[buildPayload:template] SKIP — templateName missing"); return null; }
      if (!d.language)     { console.warn("[buildPayload:template] SKIP — language missing");     return null; }
      const components = [];
      if (d.bodyParams?.length) {
        const bodyParameters = d.bodyParams
          .filter((p) => String(p.value || "").trim() !== "")
          .map((p) => ({
            type: "text",
            parameter_name: p.paramName,
            text: String(p.value),
          }));
        console.log(`[buildPayload:template] body parameters=${JSON.stringify(bodyParameters)}`);
        components.push({ type: "body", parameters: bodyParameters });
      } else {
        console.log("[buildPayload:template] no bodyParams — sending template without body parameters");
      }
      if (d.headerType && ["IMAGE", "VIDEO", "DOCUMENT"].includes(String(d.headerType).toUpperCase())) {
        if (!d.headerMediaUrl) {
          console.warn(`[buildPayload:template] headerType="${d.headerType}" but headerMediaUrl is empty — skipping header component`);
        } else {
          const mediaType = d.headerType.toLowerCase();
          components.push({ type: "header", parameters: [{ type: mediaType, [mediaType]: { link: d.headerMediaUrl } }] });
          console.log(`[buildPayload:template] header component added mediaType="${mediaType}" url="${d.headerMediaUrl}"`);
        }
      }
      if (d.buttonParams?.length) {
        for (const bp of d.buttonParams) {
          if (bp.type === "COPY_CODE" && bp.couponCode) {
            components.push({
              type: "button",
              sub_type: "copy_code",
              index: String(bp.buttonIndex),
              parameters: [{ type: "coupon_code", coupon_code: bp.couponCode }],
            });
            console.log(`[buildPayload:template] button component added sub_type=copy_code index=${bp.buttonIndex} coupon_code="${bp.couponCode}"`);
          } else if (bp.type === "URL" && bp.urlSuffix) {
            components.push({
              type: "button",
              sub_type: "url",
              index: String(bp.buttonIndex),
              parameters: [{ type: "text", text: bp.urlSuffix }],
            });
            console.log(`[buildPayload:template] button component added sub_type=url index=${bp.buttonIndex} suffix="${bp.urlSuffix}"`);
          }
        }
      }
      const payload = {
        type: "template",
        template: {
          name: d.templateName,
          language: { code: d.language || "en_US" },
          ...(components.length ? { components } : {}),
        },
      };
      console.log(`[buildPayload:template] final payload=${JSON.stringify(payload)}`);
      return payload;
    }

    case "interactiveList": {
      const interactive = {
        type: "list",
        body: { text: d.body || " " },
        action: {
          button: d.buttonLabel || "Choose",
          sections: (d.sections || []).map((sec) => ({
            title: sec.title,
            rows: (sec.rows || []).map((row) => ({
              id: row.id,
              title: row.title,
              ...(row.description ? { description: row.description } : {}),
            })),
          })),
        },
      };
      if (d.headerType === "text" && d.headerText) {
        interactive.header = { type: "text", text: d.headerText };
      }
      if (d.footer) {
        interactive.footer = { text: d.footer };
      }
      return { type: "interactive", interactive };
    }

    default:
      return null;
  }
};

/* ─────────────────────────────────────────────
   EXECUTE ACTION NODES (no message sent)
───────────────────────────────────────────── */
const executeActionNode = async (node, session, flow) => {
  const d = node.data || {};

  if (node.type === "addToGroup") {
    const { tagId, tagName } = d;
    if (!tagId) return;
    const Model = await resolveContactModel(session.contactPhone, session.companyAdmin);
    if (Model) {
      // Cast to ObjectId so $ne comparison works — node.data.tagId is a string after JSON serialization
      // but tags.tag_id in the DB is an ObjectId; string vs ObjectId always evaluates as not-equal,
      // which would cause the guard to never fire and duplicates to accumulate on repeated runs.
      let tagObjId;
      try { tagObjId = new mongoose.Types.ObjectId(tagId); } catch { tagObjId = tagId; }
      await Model.model.findOneAndUpdate(
        { _id: Model.recordId, "tags.tag_id": { $ne: tagObjId } },
        {
          $push: {
            tags: { tag_id: tagObjId, tag: tagName || "", emoji: "🏷️", order: 0, globalOrder: 0 },
            activities: { action: "Added to group", type: "whatsapp", title: `Added to group "${tagName || tagId}"`, description: `Via automation flow: ${flow?.name || "automation"}`, timestamp: new Date() },
          },
        }
      );
    }
    return;
  }

  if (node.type === "removeFromGroup") {
    const { tagId, tagName } = d;
    if (!tagId) return;
    const Model = await resolveContactModel(session.contactPhone, session.companyAdmin);
    if (Model) {
      await Model.model.findOneAndUpdate(
        { _id: Model.recordId },
        {
          $pull: { tags: { tag_id: tagId } },
          $push: { activities: { action: "Removed from group", type: "whatsapp", title: `Removed from group "${tagName || tagId}"`, description: `Via automation flow: ${flow?.name || "automation"}`, timestamp: new Date() } },
        }
      );
    }
    return;
  }

  if (node.type === "updateContact") {
    const { field, value } = d;
    if (!field || value === undefined || value === null || String(value).trim() === "") {
      console.warn(`[updateContact] SKIP — field="${field}" value="${value}"`);
      return;
    }
    const rec = await resolveContactModel(session.contactPhone, session.companyAdmin);
    if (!rec) {
      console.warn(`[updateContact] no contact found for phone=${session.contactPhone}`);
      return;
    }
    try {
      const ucVars = await buildVariablesMap(session);
      const resolvedValue = resolveVariables(String(value).trim(), ucVars);
      if (field === "notes") {
        const prefix = d.notePrefix ? resolveVariables(String(d.notePrefix), ucVars) : "";
        const suffix = d.noteSuffix ? resolveVariables(String(d.noteSuffix), ucVars) : "";
        const newTask = {
          task_id: new mongoose.Types.ObjectId(),
          taskDescription: `${prefix}${resolvedValue}${suffix}`,
          taskDueDate: null,
          taskDueTime: null,
          taskIsCompleted: false,
          createdAt: new Date(),
        };
        await rec.model.findOneAndUpdate({ _id: rec.recordId }, { $push: { tasks: newTask } });
        console.log(`[updateContact] notes → tasks[] saved for recordId=${rec.recordId}`);
      } else {
        await rec.model.findOneAndUpdate({ _id: rec.recordId }, { $set: { [field]: resolvedValue } });
        console.log(`[updateContact] field="${field}" saved for recordId=${rec.recordId}`);
      }
    } catch (e) {
      console.error(`[updateContact] DB error field="${field}":`, e.message);
    }
    return;
  }

  if (node.type === "sendEmail") {
    const { subject, body, emailProvider, fromEmail, toEmail } = d;
    console.log(`[flowEngine] sendEmail node hit — provider=${emailProvider} toEmail=${toEmail || "(contact email)"}`);

    if (!subject || !body || !emailProvider) {
      console.warn("[flowEngine] sendEmail skipped — missing subject/body/emailProvider");
      return;
    }

    const adminUser = await User.findById(session.companyAdmin);
    // Use full buildVariablesMap so session.variables (reg_*, custom vars) are included.
    // This is an improvement for all users — existing {{firstname}} etc. still resolve identically.
    const emailVars = await buildVariablesMap(session);
    emailVars.senderName = `${adminUser?.firstname || ""} ${adminUser?.lastname || ""}`.trim();

    const finalSubject = resolveVariables(subject, emailVars);
    const finalBody    = resolveVariables(body,    emailVars);
    // Also resolve {{variables}} in toEmail so superAdmin can use {{reg_email}} as recipient
    const resolvedToEmail = toEmail ? resolveVariables(toEmail, emailVars) : "";

    const rec = await resolveContactModel(session.contactPhone, session.companyAdmin).catch(() => null);
    let contact = null;
    if (rec) {
      const RecordModel = rec.type === "contact" ? Contact : Lead;
      contact = await RecordModel.findById(rec.recordId).lean().catch(() => null);
    }
    const recipient = resolvedToEmail || contact?.emailAddresses?.[0];
    if (!recipient) {
      console.warn("[flowEngine] sendEmail skipped — no recipient (contact has no email and toEmail not set)");
      return;
    }

    console.log(`[flowEngine] sendEmail attempting — provider=${emailProvider} to=${recipient} subject="${finalSubject}"`);

    try {
      const { sendEmailForUser } = require("../utils/sendEmailForUser");
      await sendEmailForUser(adminUser, { emailProvider, to: recipient, subject: finalSubject, html: finalBody });
      console.log(`[flowEngine] sendEmail SUCCESS — provider=${emailProvider} to=${recipient}`);
    } catch (e) {
      console.error(`[flowEngine] sendEmail FAILED — provider=${emailProvider} to=${recipient} error:`, e.message);
    }
    return;
  }

  if (node.type === "scheduleMeeting") {
    const {
      title = "Meeting",
      description = "",
      dateVar = "demo_date",
      duration = 60,
      provider = "google",
      timezone = "UTC",
      meetLinkVar = "meetLink",
      meetTimeVar = "meetTime",
    } = d;

    console.log(`[flowEngine] scheduleMeeting node hit — provider=${provider} dateVar=${dateVar}`);

    const smVars = await buildVariablesMap(session);
    const rawDate = smVars[dateVar] || "";
    const resolvedTitle = resolveVariables(title, smVars);
    const resolvedDesc  = resolveVariables(description, smVars);

    if (!rawDate) {
      console.warn(`[flowEngine] scheduleMeeting skipped — variable {{${dateVar}}} is empty`);
      return;
    }

    const chrono = require("chrono-node");
    const _tzNow = new Date();
    const _utcMs = new Date(_tzNow.toLocaleString("en-US", { timeZone: "UTC" })).getTime();
    const _tzMs  = new Date(_tzNow.toLocaleString("en-US", { timeZone: timezone })).getTime();
    const tzOffsetMinutes = (_tzMs - _utcMs) / 60000; // e.g. 240 for Asia/Dubai
    // Shift reference so chrono sees "now" from the target timezone's wall-clock perspective.
    // chrono's timezone option is unreliable with numeric offsets; manual shift is guaranteed.
    const refInTz = new Date(_tzNow.getTime() + tzOffsetMinutes * 60000);
    const parsedLocal = chrono.parseDate(rawDate, refInTz, { forwardDate: true });
    if (!parsedLocal) {
      console.warn(`[flowEngine] scheduleMeeting — could not parse date from: "${rawDate}"`);
      return;
    }
    // parsedLocal is "3pm" as a wall-clock Date in the target TZ; subtract offset to get true UTC.
    const parsedDate = new Date(parsedLocal.getTime() - tzOffsetMinutes * 60000);

    const meetingEndDate = new Date(parsedDate.getTime() + duration * 60000);
    const adminUser = await User.findById(session.companyAdmin);
    console.log(`[flowEngine] scheduleMeeting — parsed date: ${parsedDate.toISOString()} | duration: ${duration}m | admin: ${adminUser?._id} | googleConnected: ${!!adminUser?.googleAccessToken}`);

    let meetLink = "";
    try {
      if (provider === "google") {
        if (!adminUser?.googleAccessToken) {
          console.warn("[flowEngine] scheduleMeeting — googleAccessToken missing for admin, Google not connected");
        } else {
          console.log(`[flowEngine] scheduleMeeting — calling createGoogleMeetEvent, token starts: ${adminUser.googleAccessToken.slice(0, 20)}...`);
          const { createGoogleMeetEvent } = require("../utils/googleCalendar");
          meetLink = (await createGoogleMeetEvent(adminUser, {
            meetingTitle: resolvedTitle,
            meetingDescription: resolvedDesc,
            meetingStartDate: parsedDate,
            meetingEndDate,
          }, timezone)) || "";
          console.log(`[flowEngine] scheduleMeeting — createGoogleMeetEvent returned: "${meetLink}"`);
        }
      } else if (provider === "zoom") {
        const { createZoomMeeting } = require("../utils/zoomCalendar");
        const zoomData = await createZoomMeeting(adminUser, {
          meetingTitle: resolvedTitle,
          meetingDescription: resolvedDesc,
          meetingStartDate: parsedDate,
          meetingEndDate,
        }, timezone).catch(() => null);
        meetLink = zoomData?.joinUrl || "";
      }
    } catch (e) {
      console.error(`[flowEngine] scheduleMeeting — calendar API error:`, e.message);
    }

    // Save meeting record to contact/lead
    const smRec = await resolveContactModel(session.contactPhone, session.companyAdmin).catch(() => null);
    if (smRec) {
      const SmModel = smRec.type === "contact" ? Contact : Lead;
      await SmModel.findByIdAndUpdate(smRec.recordId, {
        $push: {
          meetings: {
            meeting_id: new mongoose.Types.ObjectId(),
            meetingTitle: resolvedTitle,
            meetingDescription: resolvedDesc,
            meetingStartDate: parsedDate,
            meetingType: "online",
            meetingProvider: provider,
            meetingLink: meetLink,
            createdAt: new Date(),
          },
        },
      }).catch((e) => console.warn("[flowEngine] scheduleMeeting — failed to save meeting record:", e.message));
    }

    // Store output variables in session
    if (!session.variables) session.variables = new Map();
    const setSessionVar = (k, v) => {
      if (session.variables instanceof Map) session.variables.set(k, v);
      else session.variables[k] = v;
    };
    setSessionVar(meetLinkVar, meetLink);
    setSessionVar(meetTimeVar, parsedDate.toLocaleString("en-US", { timeZone: timezone, dateStyle: "full", timeStyle: "short" }));
    await session.save();

    console.log(`[flowEngine] scheduleMeeting SUCCESS — link=${meetLink || "(none)"} time=${parsedDate.toISOString()}`);
    return;
  }

  if (node.type === "webhook") {
    const { url, method = "POST", headers = {}, body = {} } = d;
    if (!url) return;

    // Auto-inject contact context so receiving server knows who triggered this
    const rec = await resolveContactModel(session.contactPhone, session.companyAdmin).catch(() => null);
    let contactDoc = null;
    if (rec) {
      const RecordModel = rec.type === "contact" ? Contact : Lead;
      contactDoc = await RecordModel.findById(rec.recordId).lean().catch(() => null);
    }
    // Build session variables object so reg_* and any custom vars reach the webhook receiver.
    // Existing contact fields are unchanged — session vars are merged on top.
    const webhookSessionVars = {};
    if (session.variables) {
      const entries = session.variables instanceof Map
        ? session.variables.entries()
        : Object.entries(session.variables);
      for (const [k, v] of entries) webhookSessionVars[k] = v;
    }
    const contactContext = {
      phone:       session.contactPhone,
      firstname:   contactDoc?.firstname  || "",
      lastname:    contactDoc?.lastname   || "",
      email:       contactDoc?.emailAddresses?.[0] || "",
      company:     contactDoc?.company    || "",
      sessionId:   String(session._id),
      flowId:      String(session.flow),
      ...webhookSessionVars,  // reg_email, reg_phone, reg_firstname, custom vars
    };

    // Resolve {{variables}} in body values using contact context as the variables map
    const resolvedBody = resolveNodeData(body, contactContext);

    const isGet = method.toUpperCase() === "GET";
    let branchKey = null;
    try {
      const response = await axios({
        method,
        url,
        headers: { "Content-Type": "application/json", ...headers },
        ...(isGet
          ? { params: { ...resolvedBody, ...contactContext } }
          : { data:   { ...resolvedBody, contact: contactContext } }),
        timeout: 10000,
      });
      if (d.branchOnResponse) {
        if (d.branchMode === "jsonField") {
          const fieldValue = getNestedValue(response.data, d.branchFieldPath);
          const fieldStr  = String(fieldValue ?? "").toLowerCase();
          const targetStr = String(d.branchValue ?? "").toLowerCase();
          let passed = false;
          switch (d.branchOperator || "eq") {
            case "eq":       passed = fieldStr === targetStr; break;
            case "ne":       passed = fieldStr !== targetStr; break;
            case "contains": passed = fieldStr.includes(targetStr); break;
            case "empty":    passed = !fieldStr; break;
            case "notEmpty": passed = !!fieldStr; break;
            default:         passed = false;
          }
          branchKey = passed ? "success" : "failure";
        } else {
          branchKey = response.status >= 200 && response.status < 300 ? "success" : "failure";
        }
      }
    } catch (err) {
      console.error(`[webhook] node failed — ${method} ${url} —`, err.response?.status, err.message);
      if (d.branchOnResponse) branchKey = "failure";
    }
    return { branchKey };
  }
};

/* ─────────────────────────────────────────────
   RESOLVE CONTACT OR LEAD BY PHONE
───────────────────────────────────────────── */
const resolveContactModel = async (phone, companyAdmin) => {
  const digits = phone.replace(/\D/g, "");
  const adminUser = await User.findById(companyAdmin).select("_id");
  const agents = await User.find({ createdByWhichCompanyAdmin: companyAdmin }).select("_id");
  const ownerIds = [adminUser._id, ...agents.map((a) => a._id)];

  const contact = await Contact.findOne({
    createdBy: { $in: ownerIds },
    "phoneNumbers.number": { $regex: digits.slice(-8) },
  });
  if (contact) return { model: Contact, recordId: contact._id, type: "contact" };

  const lead = await Lead.findOne({
    createdBy: { $in: ownerIds },
    "phoneNumbers.number": { $regex: digits.slice(-8) },
  });
  if (lead) return { model: Lead, recordId: lead._id, type: "lead" };

  return null;
};

/* ─────────────────────────────────────────────
   VARIABLE RESOLUTION HELPERS
───────────────────────────────────────────── */
const resolveVariables = (text, variables) => {
  if (!text || typeof text !== "string") return text;
  return text.replace(/\{\{(\w+)\}\}/g, (_, key) => {
    if (variables && variables[key] !== undefined) return String(variables[key]);
    return `{{${key}}}`;
  });
};

const resolveNodeData = (data, variables) => {
  if (!data || typeof data !== "object") return data;
  const result = {};
  for (const [key, val] of Object.entries(data)) {
    if (typeof val === "string")  result[key] = resolveVariables(val, variables);
    else if (Array.isArray(val))  result[key] = val.map((item) => resolveNodeData(item, variables));
    else if (val && typeof val === "object") result[key] = resolveNodeData(val, variables);
    else result[key] = val;
  }
  return result;
};

const buildVariablesMap = async (session) => {
  const variables = {};
  variables.phone = session.contactPhone;
  variables.year  = String(new Date().getFullYear());
  const adminUser = await User.findById(session.companyAdmin).select("email firstname lastname").lean().catch(() => null);
  if (adminUser) {
    variables.adminEmail    = adminUser.email || "";
    variables.adminName     = `${adminUser.firstname || ""} ${adminUser.lastname || ""}`.trim();
  }
  const rec = await resolveContactModel(session.contactPhone, session.companyAdmin).catch(() => null);
  if (rec) {
    const contact = await rec.model.findById(rec.recordId).lean().catch(() => null);
    if (contact) {
      variables.firstname   = contact.firstname   || "";
      variables.lastname    = contact.lastname    || "";
      variables.email       = contact.emailAddresses?.[0] || "";
      variables.company     = contact.company     || "";
      variables.designation = contact.designation || "";
      variables.website     = contact.website     || "";
      variables.linkedin    = contact.linkedin    || "";
      variables.instagram   = contact.instagram   || "";
      variables.notes       = contact.notes       || "";
      variables.status      = contact.status      || "";
      const cvRaw = contact.customVariables;
      if (cvRaw) {
        const entries = cvRaw instanceof Map ? cvRaw.entries() : Object.entries(cvRaw);
        for (const [k, v] of entries) variables[k] = v;
      }
    }
  }
  if (session.variables) {
    const entries = session.variables instanceof Map ? session.variables.entries() : Object.entries(session.variables);
    for (const [k, v] of entries) variables[k] = v;
  }
  for (const ans of session.answers || []) {
    if (ans.question) variables[ans.question] = String(ans.answer || "");
    if (ans.nodeId)   variables[`ans_${ans.nodeId}`] = String(ans.answer || "");
  }
  return variables;
};

const evaluateCondition = (cond, variables) => {
  const fieldKey = cond.field === "_custom" ? (cond.customField || "") : (cond.field || "");
  const val    = String(variables[fieldKey] ?? "").toLowerCase();
  const target = String(cond.value ?? "").toLowerCase();
  switch (cond.operator) {
    case "eq":          return val === target;
    case "ne":          return val !== target;
    case "contains":    return val.includes(target);
    case "notContains": return !val.includes(target);
    case "startsWith":  return val.startsWith(target);
    case "endsWith":    return val.endsWith(target);
    case "gt":          return parseFloat(val) > parseFloat(target);
    case "lt":          return parseFloat(val) < parseFloat(target);
    case "gte":         return parseFloat(val) >= parseFloat(target);
    case "lte":         return parseFloat(val) <= parseFloat(target);
    case "empty":       return !val;
    case "notEmpty":    return !!val;
    default:            return false;
  }
};

const getNestedValue = (obj, path) => {
  if (!obj || !path) return undefined;
  return path.split(".").reduce((acc, key) => (acc != null ? acc[key] : undefined), obj);
};

/* ─────────────────────────────────────────────
   EXECUTE A NODE AND ADVANCE SESSION
───────────────────────────────────────────── */
const executeNode = async (session, flow, userInput) => {
  const node = flow.nodes.find((n) => n.id === session.currentNodeId);
  if (!node) {
    await endSession(session, flow, "completed");
    return;
  }

  const companyAdmin = await User.findById(session.companyAdmin);
  const { phoneNumberId, accessToken } = companyAdmin?.whatsappWaba || {};

  // Send message for message-type nodes
  if (["text", "media", "interactiveButtons", "interactiveList", "template"].includes(node.type)) {
    // Skip media node entirely if no URL configured — advance silently
    if (node.type === "media" && !node.data?.url) {
      console.warn(`[flowEngine] media node ${node.id} has no URL — skipping`);
      await advanceSession(session, flow, node, null);
      return;
    }
    if (node.type === "template") {
      console.log(`[executeNode:template] START nodeId=${node.id} templateName="${node.data?.templateName}" phone=${session.contactPhone}`);
    }
    const variables = await buildVariablesMap(session);
    if (node.type === "template") {
      console.log(`[executeNode:template] variables resolved — firstname="${variables.firstname}" phone="${variables.phone}"`);
    }
    // Use toObject() so Mongoose getter-based schema paths (like `type`) survive the spread.
    // Spreading a raw Mongoose subdocument loses prototype getters → resolvedNode.type becomes
    // undefined → buildPayload hits default: return null.
    const plainNode = node.toObject ? node.toObject() : { id: node.id, type: node.type, data: node.data, position: node.position };
    const resolvedNode = { ...plainNode, data: resolveNodeData(plainNode.data, variables) };
    if (node.type === "template") {
      console.log(`[executeNode:template] resolvedNode.data=${JSON.stringify(resolvedNode.data)}`);
    }
    const payload = buildPayload(resolvedNode);
    let metaMessageId = null;
    if (!payload) {
      console.warn(`[flowEngine] buildPayload returned null for nodeType=${node.type} nodeId=${node.id}`);
    } else if (!phoneNumberId || !accessToken) {
      console.warn(`[flowEngine] SKIP send — missing WABA credentials phoneNumberId=${!!phoneNumberId} accessToken=${!!accessToken} nodeType=${node.type} companyAdmin=${session.companyAdmin}`);
    } else {
      const metaResult = await sendWabaMessage(phoneNumberId, accessToken, session.contactPhone, payload).catch((e) => {
        console.error(`[flowEngine] sendWabaMessage FAILED nodeType=${node.type} nodeId=${node.id} phone=${session.contactPhone} error=${e?.response?.data ? JSON.stringify(e.response.data) : e.message}`);
        return null;
      });
      metaMessageId = metaResult?.messages?.[0]?.id || null;
      if (metaMessageId) console.log(`[flowEngine] sendWabaMessage OK nodeType=${node.type} msgId=${metaMessageId}`);
    }

    const d = resolvedNode.data || {};
    const storedMessageType =
      node.type === "text"     ? "text" :
      node.type === "media"    ? (d.mediaType || "image") :
      node.type === "template" ? "template" :
      "interactive";

    // Build interactive data structure for buttons/list nodes
    let interactiveData = null;
    if (node.type === "interactiveButtons") {
      interactiveData = {
        type: d.buttonType === "cta_url" ? "cta_url" : "button",
        header: d.headerType === "text" && d.headerText ? { type: "text", text: d.headerText } : null,
        body: d.body || "",
        footer: d.footer || "",
        buttons: d.buttonType === "cta_url"
          ? [{ type: "cta_url", text: d.ctaLabel || "Learn More", url: d.ctaUrl || "" }]
          : (d.buttons || []).map((btn) => ({ type: "reply", text: btn.label })),
      };
    } else if (node.type === "interactiveList") {
      interactiveData = {
        type: "list",
        header: d.headerType === "text" && d.headerText ? { type: "text", text: d.headerText } : null,
        body: d.body || "",
        footer: d.footer || "",
        buttonLabel: d.buttonLabel || "Choose",
        sections: (d.sections || []).map((sec) => ({
          title: sec.title,
          rows: (sec.rows || []).map((row) => ({ title: row.title, description: row.description || "" })),
        })),
      };
    }

    const storedContent =
      node.type === "text"     ? { text: d.message || "" } :
      node.type === "media"    ? { mediaUrl: d.url || "", caption: d.caption || "" } :
      node.type === "template" ? { text: `[Template: ${d.templateName || ""}]` } :
      { text: d.body || "", interactive: interactiveData };

    // Store outgoing message
    await WhatsAppMessage.create({
      userId: session.companyAdmin,
      to: session.contactPhone,
      from: phoneNumberId,
      phoneNumberId,
      direction: "outgoing",
      messageType: storedMessageType,
      conversationId: session.contactPhone,
      messageTimestamp: new Date(),
      metaMessageId,
      status: "sent",
      content: storedContent,
    }).catch((e) => console.error("[flowEngine] WhatsAppMessage.create failed:", e.message, "type:", storedMessageType));

    // Push real-time WebSocket event so automation messages appear in chat immediately
    console.log("[flowEngine] pushing WS for node type:", node.type, "storedMessageType:", storedMessageType, "interactiveData:", JSON.stringify(interactiveData));
    await pushWsMessageToUser(session.companyAdmin.toString(), {
      type: "whatsapp_message",
      message: {
        from: session.contactPhone,
        id: metaMessageId || `flow_${Date.now()}`,
        type: storedMessageType,
        direction: "outgoing",
        text: d.message || d.body || "",
        interactive: interactiveData,
        senderName: "Automation",
        timestamp: String(Math.floor(Date.now() / 1000)),
      },
    });

    // If this is an interactive node, WAIT for user reply (don't advance yet)
    if (["interactiveButtons", "interactiveList"].includes(node.type)) {
      session.lastActivityAt = new Date();
      await session.save();
      return;
    }

    // For text/media: advance to next node immediately
    await advanceSession(session, flow, node, null);
    return;
  }

  // captureInput: send the question, then pause and wait for user's next reply
  if (node.type === "captureInput") {
    const d = node.data || {};
    const question = d.question || d.message || "";
    console.log(`[flowEngine] captureInput node — field="${d.field}" question="${question}"`);

    // Skip if node has skipIfExists=true AND the field already has a value on the record.
    // This is opt-in per node — admins enable it only for fields like name/company
    // where re-asking adds no value. Never auto-skip email etc. where the user
    // may want to provide a different value for this specific flow.
    if (d.skipIfExists && d.field && d.field !== "notes" && d.field !== "attachment") {
      const rec = await resolveContactModel(session.contactPhone, session.companyAdmin).catch(() => null);
      if (rec) {
        const record = await rec.model.findById(rec.recordId).lean();
        const existingValue = d.field === "email"
          ? record?.emailAddresses?.[0]
          : record?.[d.field];
        if (existingValue && String(existingValue).trim()) {
          console.log(`[captureInput] skipIfExists — field="${d.field}" already="${existingValue}" — advancing`);
          await advanceSession(session, flow, node, null);
          return;
        }
      }
    }
    if (question && phoneNumberId && accessToken) {
      const variables = await buildVariablesMap(session);
      const resolvedQuestion = resolveVariables(question, variables);
      const ciResult = await sendWabaMessage(phoneNumberId, accessToken, session.contactPhone, {
        type: "text", text: { body: resolvedQuestion },
      }).catch(e => { console.error("[captureInput] send failed:", e.message); return null; });
      const ciMsgId = ciResult?.messages?.[0]?.id || null;
      await WhatsAppMessage.create({
        userId: session.companyAdmin, to: session.contactPhone, from: phoneNumberId,
        phoneNumberId, direction: "outgoing", messageType: "text",
        conversationId: session.contactPhone, messageTimestamp: new Date(),
        metaMessageId: ciMsgId, status: "sent", content: { text: resolvedQuestion },
      }).catch(e => console.error("[captureInput] WhatsAppMessage.create failed:", e.message));
      await pushWsMessageToUser(session.companyAdmin.toString(), {
        type: "whatsapp_message",
        message: {
          from: session.contactPhone, id: ciMsgId || `ci_${Date.now()}`,
          type: "text", direction: "outgoing", text: resolvedQuestion,
          senderName: "Automation", status: "sent",
        },
      });
    }
    session.lastActivityAt = new Date();
    await session.save();
    return;
  }

  // questionnaire: send first question and wait
  if (node.type === "questionnaire") {
    const questions = node.data?.questions || [];
    console.log(`[questionnaire] executeNode — ${questions.length} questions`);
    if (!questions.length) {
      await advanceSession(session, flow, node, null);
      return;
    }
    const companyAdmin = await User.findById(session.companyAdmin);
    const { phoneNumberId, accessToken } = companyAdmin?.whatsappWaba || {};
    session.questionnaireState = { nodeId: node.id, questionIndex: 0, retryCount: 0 };
    session.markModified("questionnaireState");
    session.lastActivityAt = new Date();
    await session.save();
    if (phoneNumberId && accessToken) {
      const qResult = await sendWabaMessage(phoneNumberId, accessToken, session.contactPhone, {
        type: "text", text: { body: questions[0].text },
      }).catch(e => { console.error("[questionnaire] failed to send first question:", e.message); return null; });
      const qMsgId = qResult?.messages?.[0]?.id || null;
      await WhatsAppMessage.create({
        userId: session.companyAdmin, to: session.contactPhone, from: phoneNumberId,
        phoneNumberId, direction: "outgoing", messageType: "text",
        conversationId: session.contactPhone, messageTimestamp: new Date(),
        metaMessageId: qMsgId, status: "sent", content: { text: questions[0].text },
      }).catch(e => console.error("[questionnaire] WhatsAppMessage.create failed:", e.message));
      await pushWsMessageToUser(session.companyAdmin.toString(), {
        type: "whatsapp_message",
        message: {
          from: session.contactPhone, id: qMsgId || `q_${Date.now()}`,
          type: "text", direction: "outgoing", text: questions[0].text,
          senderName: "Automation", status: "sent",
        },
      });
    }
    return;
  }

  // waFlow: send a Meta WhatsApp Flow interactive message, then wait for nfm_reply
  if (node.type === "waFlow") {
    const { metaFlowId, isDraft } = node.data || {};
    if (!metaFlowId) {
      console.warn("[waFlow] no metaFlowId configured on node — skipping to next");
      await advanceSession(session, flow, node, null);
      return;
    }
    const companyAdmin = await User.findById(session.companyAdmin);
    const { phoneNumberId, accessToken } = companyAdmin?.whatsappWaba || {};
    if (phoneNumberId && accessToken) {
      const flowToken = `${session._id}_${node.id}`;
      const liveFlow = node.data.metaFlowDbId
        ? await MetaFlow.findById(node.data.metaFlowDbId).select("metaStatus screens fieldMappings").lean()
        : null;
      let nodeData = liveFlow
        ? {
            ...node.data,
            isDraft: liveFlow.metaStatus !== "PUBLISHED",
            initialScreen: liveFlow.screens?.[0]?.id ? sanitizeFlowId(liveFlow.screens[0].id) : node.data.initialScreen,
          }
        : node.data;

      // Pre-fill contact data into flow fields if enabled
      if (node.data.prefillEnabled && liveFlow?.fieldMappings?.length > 0) {
        try {
          const rec = await resolveContactModel(session.contactPhone, session.companyAdmin);
          if (rec) {
            const RecordModel = rec.type === "contact" ? Contact : Lead;
            const contact = await RecordModel.findById(rec.recordId).lean();
            if (contact) {
              const CONTACT_VALUES = {
                firstname:   contact.firstname || "",
                lastname:    contact.lastname || "",
                email:       contact.emailAddresses?.[0] || "",
                phone:       session.contactPhone || "",
                company:     contact.company || "",
                designation: contact.designation || "",
                website:     contact.website || "",
                linkedin:    contact.linkedin || "",
                instagram:   contact.instagram || "",
                notes:       contact.notes || "",
              };
              const prefillData = {};
              for (const mapping of liveFlow.fieldMappings) {
                const val = CONTACT_VALUES[mapping.contactField];
                if (val) prefillData[mapping.componentName] = val;
              }
              if (Object.keys(prefillData).length > 0) {
                nodeData = {
                  ...nodeData,
                  prefillData,
                  initialScreen: liveFlow.screens?.[0]?.id ? sanitizeFlowId(liveFlow.screens[0].id) : nodeData.initialScreen,
                };
              }
            }
          }
        } catch (prefillErr) {
          console.warn("[waFlow] prefill lookup failed:", prefillErr.message);
        }
      }

      const payload = buildFlowMessagePayload(nodeData, flowToken);
      const waFlowResult = await sendWabaMessage(phoneNumberId, accessToken, session.contactPhone, payload)
        .catch((e) => { console.error("[waFlow] send failed:", e.response?.data || e.message); return null; });
      const waFlowMsgId = waFlowResult?.messages?.[0]?.id || null;

      // Save to DB + push WS so flow message appears in CRM chat
      const waFlowInteractive = payload.interactive || null;
      await WhatsAppMessage.create({
        userId: session.companyAdmin,
        to: session.contactPhone,
        from: phoneNumberId,
        phoneNumberId,
        direction: "outgoing",
        messageType: "interactive",
        conversationId: session.contactPhone,
        messageTimestamp: new Date(),
        metaMessageId: waFlowMsgId,
        status: "sent",
        content: {
          interactive: waFlowInteractive,
          text: nodeData.bodyText || "Please fill in the form below.",
        },
      }).catch((e) => console.error("[waFlow] WhatsAppMessage.create failed:", e.message));

      await pushWsMessageToUser(session.companyAdmin.toString(), {
        type: "whatsapp_message",
        message: {
          from: session.contactPhone,
          id: waFlowMsgId || `wf_${Date.now()}`,
          type: "interactive",
          direction: "outgoing",
          text: nodeData.bodyText || "Please fill in the form below.",
          interactive: waFlowInteractive,
          senderName: "Automation",
          status: "sent",
          timestamp: String(Math.floor(Date.now() / 1000)),
        },
      });
    }
    session.lastActivityAt = new Date();
    await session.save();
    return; // wait for nfm_reply
  }

  // ── CSAT node — send 1-5 star list, wait for reply ──────────────────────────
  if (node.type === "csat") {
    console.log(`[csat] executeNode — sending list to ${session.contactPhone} phoneNumberId=${phoneNumberId || "MISSING"}`);
    const d = node.data || {};
    const variables = await buildVariablesMap(session);
    const questionText = resolveVariables(d.question || "How would you rate your experience?", variables);
    const csatPayload = {
      type: "interactive",
      interactive: {
        type: "list",
        body: { text: questionText },
        action: {
          button: "Rate Now",
          sections: [{ title: "Select your rating", rows: [
            { id: "csat_5", title: "⭐⭐⭐⭐⭐ Excellent (5)" },
            { id: "csat_4", title: "⭐⭐⭐⭐ Good (4)" },
            { id: "csat_3", title: "⭐⭐⭐ Average (3)" },
            { id: "csat_2", title: "⭐⭐ Below average (2)" },
            { id: "csat_1", title: "⭐ Poor (1)" },
          ] }],
        },
      },
    };
    if (phoneNumberId && accessToken) {
      await sendWabaMessage(phoneNumberId, accessToken, session.contactPhone, csatPayload)
        .catch(e => console.error("[csat] send failed:", e.message));
      await WhatsAppMessage.create({
        userId: session.companyAdmin, to: session.contactPhone, from: phoneNumberId, phoneNumberId,
        direction: "outgoing", messageType: "interactive", conversationId: session.contactPhone,
        messageTimestamp: new Date(), status: "sent", content: { text: questionText, interactive: { type: "list" } },
      }).catch(() => {});
      await pushWsMessageToUser(session.companyAdmin.toString(), {
        type: "whatsapp_message",
        message: { from: session.contactPhone, id: `csat_${Date.now()}`, type: "interactive",
          direction: "outgoing", text: questionText, senderName: "Automation",
          timestamp: String(Math.floor(Date.now() / 1000)) },
      }).catch(() => {});
    }
    session.lastActivityAt = new Date();
    await session.save();
    return;
  }

  // ── locationRequest node — send location request button, wait for reply ──────
  if (node.type === "locationRequest") {
    const d = node.data || {};
    const variables = await buildVariablesMap(session);
    const bodyText = resolveVariables(d.body || d.message || "Please share your location.", variables);
    const locPayload = {
      type: "interactive",
      interactive: {
        type: "location_request_message",
        body: { text: bodyText },
        action: { name: "send_location" },
      },
    };
    if (phoneNumberId && accessToken) {
      const locResult = await sendWabaMessage(phoneNumberId, accessToken, session.contactPhone, locPayload)
        .catch(e => { console.error("[locationRequest] send failed:", e.message); return null; });
      const locMsgId = locResult?.messages?.[0]?.id || null;
      await WhatsAppMessage.create({
        userId: session.companyAdmin, to: session.contactPhone, from: phoneNumberId, phoneNumberId,
        direction: "outgoing", messageType: "interactive", conversationId: session.contactPhone,
        messageTimestamp: new Date(), metaMessageId: locMsgId, status: "sent",
        content: { text: bodyText, interactive: { type: "location_request_message" } },
      }).catch(() => {});
      await pushWsMessageToUser(session.companyAdmin.toString(), {
        type: "whatsapp_message",
        message: {
          from: session.contactPhone, id: locMsgId || `loc_${Date.now()}`,
          type: "interactive", direction: "outgoing", text: bodyText,
          senderName: "Automation", status: "sent",
        },
      }).catch(() => {});
    }
    session.lastActivityAt = new Date();
    await session.save();
    return;
  }

  // ── setVariable node — save var to session + contact ─────────────────────────
  if (node.type === "setVariable") {
    const d = node.data || {};
    const varName = d.varName?.trim();
    if (varName) {
      let value = "";
      if (!d.valueSource || d.valueSource === "static") {
        value = d.value || "";
      } else if (d.valueSource === "contact") {
        const rec = await resolveContactModel(session.contactPhone, session.companyAdmin).catch(() => null);
        if (rec) {
          const contact = await rec.model.findById(rec.recordId).lean().catch(() => null);
          value = contact?.[d.contactField] || "";
        }
      } else if (d.valueSource === "answer") {
        const ans = session.answers.find(a => a.nodeId === d.answerNodeId);
        value = String(ans?.answer || "");
      }
      if (!session.variables) session.variables = new Map();
      session.variables.set(varName, String(value));
      session.markModified("variables");
      const rec = await resolveContactModel(session.contactPhone, session.companyAdmin).catch(() => null);
      if (rec) {
        await rec.model.findByIdAndUpdate(rec.recordId, { $set: { [`customVariables.${varName}`]: String(value) } }).catch(() => {});
      }
    }
    await session.save();
    await advanceSession(session, flow, node, null);
    return;
  }

  // ── jump node — jump to target with loop protection ───────────────────────────
  if (node.type === "jump") {
    const targetNodeId = node.data?.targetNodeId;
    if (!targetNodeId) { await advanceSession(session, flow, node, null); return; }
    const jumpCount = (session.jumpCount || 0) + 1;
    if (jumpCount > 10) {
      console.error(`[jump] max iterations exceeded — ending session phone=${session.contactPhone}`);
      await endSession(session, flow, "error");
      return;
    }
    const targetNode = flow.nodes.find(n => n.id === targetNodeId);
    if (!targetNode) { await advanceSession(session, flow, node, null); return; }
    session.currentNodeId = targetNodeId;
    session.jumpCount = jumpCount;
    session.lastActivityAt = new Date();
    await session.save();
    await executeNode(session, flow, null);
    return;
  }

  // ── condition node — evaluate branches, route by matched key ─────────────────
  if (node.type === "condition") {
    const branches = node.data?.branches || [];
    const variables = await buildVariablesMap(session);
    let matchedBranchIndex = -1;

    for (let i = 0; i < branches.length; i++) {
      const branch = branches[i];
      const logic = branch.logic || "ALL";
      const conditions = branch.conditions || [];
      if (!conditions.length) continue;
      const results = conditions.map(cond => evaluateCondition(cond, variables));
      const passes = logic === "ALL" ? results.every(Boolean) : results.some(Boolean);
      if (passes) { matchedBranchIndex = i; break; }
    }

    const matchedBranchKey = matchedBranchIndex >= 0 ? branches[matchedBranchIndex]?.key : null;
    const outEdges = flow.edges.filter((e) => e.source === node.id);

    let condNextEdge;
    if (matchedBranchIndex >= 0) {
      // Branch matched: exact sourceHandle first, then positional fallback (handles old null-sourceHandle flows)
      condNextEdge = outEdges.find((e) => e.sourceHandle === matchedBranchKey)
                  || outEdges[matchedBranchIndex];
    } else {
      // No branch matched (else/default): exact "default" handle first, then last edge
      condNextEdge = outEdges.find((e) => e.sourceHandle === "default")
                  || outEdges[outEdges.length - 1];
    }

    console.log(`[condition] node=${node.id} matchedBranchIndex=${matchedBranchIndex} key=${matchedBranchKey} → target=${condNextEdge?.target} sourceHandle="${condNextEdge?.sourceHandle}" vars=${JSON.stringify(Object.fromEntries(Object.entries(variables).filter(([k]) => ["firstname","lastname","email","phone","status"].includes(k))))}`);

    if (!condNextEdge) { await endSession(session, flow, "completed"); return; }
    const condNextNode = flow.nodes.find((n) => n.id === condNextEdge.target);
    if (!condNextNode) { await endSession(session, flow, "completed"); return; }
    session.currentNodeId = condNextNode.id;
    session.lastActivityAt = new Date();
    await session.save();
    await executeNode(session, flow, null);
    return;
  }

  // ── abSplit node — random traffic split ───────────────────────────────────────
  if (node.type === "abSplit") {
    const percentA = node.data?.percentA ?? 50;
    const roll = Math.random() * 100;
    const branchKey = roll < percentA ? "path_a" : "path_b";
    const abOutEdges = flow.edges.filter((e) => e.source === node.id);

    // Prefer exact sourceHandle match; fall back positionally (path_a=first edge, path_b=last edge)
    let abNextEdge = abOutEdges.find((e) => e.sourceHandle === branchKey);
    if (!abNextEdge) {
      abNextEdge = branchKey === "path_a" ? abOutEdges[0] : abOutEdges[abOutEdges.length - 1];
    }

    console.log(`[abSplit] roll=${roll.toFixed(1)} percentA=${percentA} → ${branchKey} target=${abNextEdge?.target} sourceHandle="${abNextEdge?.sourceHandle}"`);

    if (!abNextEdge) { await endSession(session, flow, "completed"); return; }
    const abNextNode = flow.nodes.find((n) => n.id === abNextEdge.target);
    if (!abNextNode) { await endSession(session, flow, "completed"); return; }
    session.currentNodeId = abNextNode.id;
    session.lastActivityAt = new Date();
    await session.save();
    await executeNode(session, flow, null);
    return;
  }

  // ── drip node — schedule delayed message via EventBridge ─────────────────────
  if (node.type === "drip") {
    const d = node.data || {};
    const delayMs = (((d.days || 0) * 86400) + ((d.hours || 0) * 3600) + ((d.minutes || 0) * 60) + (d.seconds || 0)) * 1000;
    if (delayMs <= 0) {
      const variables = await buildVariablesMap(session);
      const message = resolveVariables(d.message || "", variables);
      if (message && phoneNumberId && accessToken) {
        await sendWabaMessage(phoneNumberId, accessToken, session.contactPhone, { type: "text", text: { body: message } }).catch(() => {});
      }
      await advanceSession(session, flow, node, null);
      return;
    }
    const fireAt = new Date(Date.now() + delayMs);
    const scheduleTime = fireAt.toISOString().slice(0, 19);
    const scheduleName = `drip-${session._id}-${node.id}`.slice(0, 64);
    try {
      const { createDripSchedule } = require("./awsScheduler");
      await createDripSchedule({ scheduleName, scheduleTime, sessionId: String(session._id), nodeId: node.id });
      session.dripScheduleNames = [...(session.dripScheduleNames || []), scheduleName];
      session.dripScheduledAt = fireAt;
      session.lastActivityAt = fireAt;
      await session.save();
      console.log(`[drip] scheduled ${scheduleName} for ${scheduleTime}`);
    } catch (err) {
      console.error("[drip] schedule failed:", err.message, "— advancing immediately");
      await advanceSession(session, flow, node, null);
    }
    return;
  }

  // ── delay node — schedule resume via EventBridge (same mechanism as drip) ────
  if (node.type === "delay") {
    const d = node.data || {};
    const delayMs =
      ((d.days    || 0) * 86400 +
       (d.hours   || 0) * 3600  +
       (d.minutes || 0) * 60    +
       (d.seconds || 0)) * 1000;
    if (delayMs <= 0) {
      await advanceSession(session, flow, node, null);
      return;
    }
    const fireAt       = new Date(Date.now() + delayMs);
    const scheduleTime = fireAt.toISOString().slice(0, 19);
    const scheduleName = `delay-${session._id}-${node.id}`.slice(0, 64);
    try {
      const { createDripSchedule } = require("./awsScheduler");
      await createDripSchedule({ scheduleName, scheduleTime, sessionId: String(session._id), nodeId: node.id, eventType: "WABA_DELAY_EXECUTE" });
      session.dripScheduleNames = [...(session.dripScheduleNames || []), scheduleName];
      session.dripScheduledAt   = fireAt;
      session.lastActivityAt    = fireAt;
      await session.save();
      console.log(`[delay] scheduled ${scheduleName} for ${scheduleTime} (${delayMs}ms)`);
    } catch (err) {
      console.error("[delay] schedule failed:", err.message, "— advancing immediately");
      await advanceSession(session, flow, node, null);
    }
    return;
  }

  // Action nodes (webhook can now return branchKey for response-branching)
  if (["addToGroup", "removeFromGroup", "updateContact", "sendEmail", "webhook", "scheduleMeeting"].includes(node.type)) {
    const result = await executeActionNode(node, session, flow);
    await advanceSession(session, flow, node, result?.branchKey || null);
    return;
  }
};

/* ─────────────────────────────────────────────
   ADVANCE SESSION TO NEXT NODE
   userInput: button id or text (for branching)
───────────────────────────────────────────── */
const advanceSession = async (session, flow, currentNode, userInput) => {
  let nextEdge;

  // Branching: if the current node has outgoing edges with sourceHandle, match by userInput
  const outEdges = flow.edges.filter((e) => e.source === currentNode.id);

  if (outEdges.length === 0) {
    // No next node — flow ends
    await endSession(session, flow, "completed");
    return;
  }

  if (userInput && outEdges.some((e) => e.sourceHandle)) {
    nextEdge = outEdges.find((e) => e.sourceHandle === userInput);
    if (!nextEdge) {
      // No exact handle match — for "default" (condition/else branch), prefer edge with
      // null/missing sourceHandle (saved before named handles were added); absolute fallback = last edge
      nextEdge = userInput === "default"
        ? (outEdges.find((e) => !e.sourceHandle) || outEdges[outEdges.length - 1])
        : outEdges[0];
    }
  } else {
    nextEdge = outEdges[0];
  }
  console.log(`[advanceSession] node=${currentNode.id} type=${currentNode.type} userInput="${userInput}" nextEdge.target=${nextEdge?.target} sourceHandle="${nextEdge?.sourceHandle}"`);

  const nextNode = flow.nodes.find((n) => n.id === nextEdge.target);
  if (!nextNode) {
    await endSession(session, flow, "completed");
    return;
  }

  session.currentNodeId = nextNode.id;
  session.lastActivityAt = new Date();
  await session.save();

  // Execute next node
  await executeNode(session, flow, null);
};

/* ─────────────────────────────────────────────
   SAVE CAPTURED FIELD — calls internal API for dynamic error messages
───────────────────────────────────────────── */
const INTERNAL_API_BASE = process.env.INTERNAL_API_BASE || "https://nf6fp9tcn6.execute-api.eu-north-1.amazonaws.com";

const saveCapturedField = async (session, field, value, meta = {}, validation = {}, options = {}) => {
  console.log(`[captureInput] saveCapturedField called — field="${field}" value="${value}" phone=${session.contactPhone}`);

  // When summary mode is on, skip saving notes field as individual task entry
  if (field === "notes" && options.skipNotesField) {
    console.log(`[captureInput] skipNotesField=true — skipping individual note task (will appear in summary)`);
    return { ok: true };
  }

  if (!field) {
    console.warn("[captureInput] SKIP — no field configured on node");
    return { ok: false, message: "No field configured on this node." };
  }
  if (field !== "attachment" && (!value || !String(value).trim())) {
    console.warn(`[captureInput] SKIP — empty value for field="${field}"`);
    return { ok: false, message: "Please send a valid reply." };
  }

  const rec = await resolveContactModel(session.contactPhone, session.companyAdmin);
  if (!rec) {
    console.error(`[captureInput] FAILED — no contact/lead found for phone="${session.contactPhone}" companyAdmin=${session.companyAdmin}`);
    return { ok: false, message: "Contact not found." };
  }
  console.log(`[captureInput] found ${rec.type} id=${rec.recordId}`);

  try {
    await axios.post(
      `${INTERNAL_API_BASE}/api/internal/capture-field`,
      {
        contact_id: rec.recordId.toString(),
        category: rec.type,
        field,
        value,
        fileName: meta.fileName,
        fileSize: meta.fileSize,
        mimeType: meta.mimeType,
        minLength: validation.minLength,
        maxLength: validation.maxLength,
        validationPattern: validation.validationPattern,
        validationError: validation.validationError,
      },
      {
        headers: {
          "x-internal-service": "wabaFlowEngine",
          "x-user-id": session.companyAdmin.toString(),
          "Content-Type": "application/json",
        },
        timeout: 10000,
      }
    );
    console.log(`[captureInput] API save OK — field="${field}"`);
    return { ok: true };
  } catch (err) {
    const apiMessage = err.response?.data?.message || err.message || "Failed to save.";
    console.error(`[captureInput] API save FAILED — field="${field}" status=${err.response?.status} message="${apiMessage}"`);
    return { ok: false, message: apiMessage };
  }
};

/* ─────────────────────────────────────────────
   FIELD LABELS — used by summary note builder and waFlow/questionnaire handlers
───────────────────────────────────────────── */
const FIELD_LABELS = {
  firstname: "Name", lastname: "Last Name", email: "Email",
  company: "Company", designation: "Job Title", phone: "Phone",
  notes: "Note", website: "Website", linkedin: "LinkedIn",
  instagram: "Instagram", status: "Status", attachment: "File",
};

/* ─────────────────────────────────────────────
   HANDLE INCOMING USER MESSAGE
   Called from webhook handler
───────────────────────────────────────────── */
const handleIncomingMessage = async (companyAdminId, fromPhone, messageType, messageContent, senderName = "") => {
  // 0. On-demand timeout check — expire stale sessions for THIS user before processing.
  //    Covers the gap between hourly cron fires. If a session timed out, end it + send reply
  //    so the user gets the timeout message on their very next incoming message.
  {
    const staleSession = await WabaFlowSession.findOne({ companyAdmin: companyAdminId, contactPhone: fromPhone, status: "active" });
    if (staleSession) {
      const staleFlow = await WabaFlow.findById(staleSession.flow).lean();
      if (staleFlow) {
        const timeoutHours   = staleFlow.timeoutHours   ?? 24;
        const timeoutMinutes = staleFlow.timeoutMinutes ?? 0;
        const timeoutMs = ((timeoutHours * 60) + timeoutMinutes) * 60 * 1000;
        if (timeoutMs > 0) {
          const cutoff = new Date(Date.now() - timeoutMs);
          if (staleSession.lastActivityAt < cutoff) {
            console.log(`[flowEngine] on-demand timeout detected phone=${fromPhone} lastActivity=${staleSession.lastActivityAt}`);
            if (staleFlow.timeoutReply?.trim()) {
              const ca = await User.findById(companyAdminId).select("whatsappWaba").lean();
              const { phoneNumberId, accessToken } = ca?.whatsappWaba || {};
              if (phoneNumberId && accessToken) {
                await sendWabaMessage(phoneNumberId, accessToken, fromPhone, {
                  type: "text", text: { body: staleFlow.timeoutReply.trim() },
                }).catch((e) => console.error("[flowEngine] on-demand timeout send failed:", e.message));
              }
            }
            await endSession(staleSession, staleFlow, "timeout").catch(() => {});
            // Don't return — fall through so this message can start a new session
          }
        }
      }
    }
  }

  // 1. Check for active flow session
  const session = await WabaFlowSession.findOne({
    companyAdmin: companyAdminId,
    contactPhone: fromPhone,
    status: "active",
  });

  if (session) {
    const flow = await WabaFlow.findById(session.flow);
    if (!flow) return;

    // ── Cancel keyword check ──────────────────────────────────
    const rawText = (messageContent?.text?.body || messageContent?.text || messageContent?._msgText || "").trim().toLowerCase();
    const DEFAULT_CANCEL_KEYWORDS = ["cancel", "stop", "exit"];
    const flowCancelKeywords = (flow.cancelKeyword || "").split(",").map(k => k.trim().toLowerCase()).filter(Boolean);
    const isCancelMessage = DEFAULT_CANCEL_KEYWORDS.includes(rawText) || flowCancelKeywords.includes(rawText);

    if (isCancelMessage) {
      console.log(`[flowEngine] cancel keyword received="${rawText}" — ending session for ${fromPhone}`);
      await endSession(session, flow, "cancelled").catch((e) => console.error("[flowEngine] endSession failed:", e.message));
      try {
        const companyAdmin = await User.findById(companyAdminId).select("whatsappWaba").lean();
        const { phoneNumberId, accessToken } = companyAdmin?.whatsappWaba || {};
        console.log(`[flowEngine:cancel] phoneNumberId=${phoneNumberId ? "SET" : "MISSING"} accessToken=${accessToken ? "SET" : "MISSING"}`);
        if (phoneNumberId && accessToken) {
          const cancelBody = flow.cancelReply?.trim() || "You have exited the flow. Type your message anytime to start again.";
          console.log(`[flowEngine:cancel] sending cancelBody="${cancelBody}" to=${fromPhone}`);
          const metaResult = await sendWabaMessage(phoneNumberId, accessToken, fromPhone, {
            type: "text",
            text: { body: cancelBody },
          }).catch((e) => { console.error("[flowEngine:cancel] send failed:", e.response?.data || e.message); return null; });
          console.log(`[flowEngine:cancel] metaResult msgId=${metaResult?.messages?.[0]?.id || "null"}`);

          // Save to DB so it appears in CRM chat
          await WhatsAppMessage.create({
            userId:           companyAdminId,
            to:               fromPhone,
            from:             phoneNumberId,
            phoneNumberId,
            direction:        "outgoing",
            messageType:      "text",
            conversationId:   fromPhone,
            messageTimestamp: new Date(),
            metaMessageId:    metaResult?.messages?.[0]?.id || null,
            status:           "sent",
            content:          { text: cancelBody },
          }).catch((e) => console.error("[flowEngine] cancel reply DB save failed:", e.message));

          // Push real-time WebSocket so it appears instantly in chat
          await pushWsMessageToUser(companyAdminId.toString(), {
            type: "whatsapp_message",
            message: {
              from:       fromPhone,
              id:         metaResult?.messages?.[0]?.id || `cancel_${Date.now()}`,
              type:       "text",
              direction:  "outgoing",
              text:       cancelBody,
              senderName: "Automation",
              timestamp:  String(Math.floor(Date.now() / 1000)),
            },
          }).catch(() => {});
        }
      } catch (e) {
        console.error("[flowEngine] failed to send cancel confirmation:", e.message);
      }
      return;
    }

    const currentNode = flow.nodes.find((n) => n.id === session.currentNodeId);

    // ── Drip/Delay guard: session waiting for EventBridge — ignore user messages ──
    if ((currentNode?.type === "drip" || currentNode?.type === "delay") && session.dripScheduledAt) {
      console.log(`[${currentNode.type}] message received while pending — ignoring until scheduled fire phone=${fromPhone}`);
      session.lastActivityAt = new Date();
      await session.save();
      return;
    }

    // ── WhatsApp Flow nfm_reply ───────────────────────────────────
    // Triggered when user submits a Meta WhatsApp Flow (native form)
    if (messageType === "interactive" && messageContent?.interactiveType === "nfm_reply") {
      console.log(`[waFlow] nfm_reply received phone=${fromPhone} token=${messageContent.flowToken}`);
      if (currentNode?.type === "waFlow") {
        const flowData = messageContent.flowResponseData || {};
        // Save each mapped field to the contact
        const metaFlowDbId = currentNode.data?.metaFlowDbId;
        let fieldMappings = currentNode.data?.fieldMappings || [];
        // Always load from DB when metaFlowDbId is present so edits in FlowEditorModal take effect immediately
        if (metaFlowDbId) {
          const mf = await MetaFlow.findById(metaFlowDbId).lean();
          if (mf?.fieldMappings?.length) fieldMappings = mf.fieldMappings;
        }
        console.log(`[waFlow][DEBUG] FULL flowData=${JSON.stringify(flowData)}`);
        console.log(`[waFlow][DEBUG] fieldMappings count=${fieldMappings.length} mappings=${JSON.stringify(fieldMappings.map(m => ({ comp: m.componentName, field: m.contactField })))}`);
        console.log(`[waFlow][DEBUG] company_name in flowData? ${Object.prototype.hasOwnProperty.call(flowData, "company_name")} value=${JSON.stringify(flowData["company_name"])}`);
        for (const mapping of fieldMappings) {
          const rawVal = flowData[mapping.componentName];
          console.log(`[waFlow][DEBUG] mapping comp="${mapping.componentName}" → field="${mapping.contactField}" rawVal=${JSON.stringify(rawVal)} found=${rawVal !== undefined && rawVal !== null && rawVal !== ""}`);
          if (rawVal === undefined || rawVal === null || rawVal === "") {
            console.warn(`[waFlow][DEBUG] SKIP comp="${mapping.componentName}" — not in flowData or empty`);
            continue;
          }
          const value = Array.isArray(rawVal) ? rawVal.join(", ") : String(rawVal);
          console.log(`[waFlow][DEBUG] SAVING field="${mapping.contactField}" value="${value}"`);
          const saveResult = await saveCapturedField(session, mapping.contactField, value);
          if (!saveResult.ok) {
            console.warn(`[waFlow][DEBUG] SAVE FAILED field=${mapping.contactField} err=${saveResult.message}`);
          } else {
            console.log(`[waFlow][DEBUG] SAVE OK field="${mapping.contactField}"`);
          }
        }
        // Push combined form submission to session.answers for summary note
        const formParts = fieldMappings
          .map(m => {
            const rawVal = flowData[m.componentName];
            if (rawVal === undefined || rawVal === null || rawVal === "") return null;
            const value = Array.isArray(rawVal) ? rawVal.join(", ") : String(rawVal);
            const fieldLabel = FIELD_LABELS[m.contactField] || m.componentName;
            return `${fieldLabel}: ${value}`;
          })
          .filter(Boolean);
        if (formParts.length) {
          session.answers.push({
            nodeId: currentNode.id,
            nodeType: "waFlow",
            question: currentNode.data?.header || currentNode.data?.body || "Form",
            answer: formParts.join(" | "),
            answeredAt: new Date(),
          });
          session.lastActivityAt = new Date();
          await session.save();
        }
      }
      await advanceSession(session, flow, currentNode, null);
      return;
    }

    // ── waFlow guard: user sends text while waiting for Flow submission ──
    if (currentNode?.type === "waFlow" && messageType === "text") {
      console.log(`[waFlow] text received while waiting for flow response — resending flow to ${fromPhone}`);
      try {
        const companyAdmin = await User.findById(companyAdminId).select("whatsappWaba").lean();
        const { phoneNumberId, accessToken } = companyAdmin?.whatsappWaba || {};
        if (phoneNumberId && accessToken && currentNode.data?.metaFlowId) {
          const flowToken = `${session._id}_${currentNode.id}`;
          const liveFlowResend = currentNode.data.metaFlowDbId
            ? await MetaFlow.findById(currentNode.data.metaFlowDbId).select("metaStatus screens").lean()
            : null;
          const resendNodeData = liveFlowResend
            ? {
                ...currentNode.data,
                isDraft: liveFlowResend.metaStatus !== "PUBLISHED",
                initialScreen: liveFlowResend.screens?.[0]?.id ? sanitizeFlowId(liveFlowResend.screens[0].id) : currentNode.data.initialScreen,
              }
            : currentNode.data;
          const payload = buildFlowMessagePayload(resendNodeData, flowToken);
          await sendWabaMessage(phoneNumberId, accessToken, fromPhone, payload).catch(() => {});
          await sendWabaMessage(phoneNumberId, accessToken, fromPhone, {
            type: "text",
            text: { body: "Please complete the form above to continue." },
          }).catch(() => {});
        }
      } catch (e) {
        console.error("[waFlow] resend error:", e.message);
      }
      session.lastActivityAt = new Date();
      await session.save();
      return;
    }

    // Extract user's answer
    let userAnswer = null;
    let buttonId = null;

    if (messageType === "button") {
      // content is spread flat: buttonText, buttonPayload (not nested under .button)
      userAnswer = messageContent?.buttonText || messageContent?.button?.text || messageContent?.text;
      buttonId = messageContent?.buttonPayload || messageContent?.button?.payload || userAnswer;
    } else if (messageType === "interactive") {
      // content is spread flat: interactiveTitle, interactiveId
      userAnswer = messageContent?.interactiveTitle ||
                   messageContent?.interactive?.button_reply?.title ||
                   messageContent?.interactive?.list_reply?.title;
      buttonId = messageContent?.interactiveId ||
                 messageContent?.interactive?.button_reply?.id ||
                 messageContent?.interactive?.list_reply?.id;
    } else {
      userAnswer = messageContent?.text?.body || messageContent?.text || String(messageContent || "");
    }

    // Save answer to session
    if (currentNode && userAnswer) {
      session.answers.push({
        nodeId: currentNode.id,
        nodeType: currentNode.type,
        question: currentNode.data?.body || currentNode.data?.message || currentNode.data?.question || "",
        answer: userAnswer,
        answeredAt: new Date(),
      });
      session.lastActivityAt = new Date();
      await session.save();
    }

    // ── interactiveButtons / interactiveList guard ────────────────
    // If session is paused at a button/list node and user sends plain text → resend and stay
    if (
      ["interactiveButtons", "interactiveList"].includes(currentNode?.type) &&
      messageType === "text"
    ) {
      console.log(`[flowEngine] text received while waiting for button reply — resending node type=${currentNode.type} phone=${fromPhone}`);
      try {
        const companyAdmin = await User.findById(companyAdminId).select("whatsappWaba").lean();
        const { phoneNumberId, accessToken } = companyAdmin?.whatsappWaba || {};
        if (phoneNumberId && accessToken) {
          const plainNode = currentNode.toObject ? currentNode.toObject() : currentNode;
          const payload = buildPayload(plainNode);
          if (payload) {
            const resendResult = await sendWabaMessage(phoneNumberId, accessToken, fromPhone, payload).catch(() => null);
            const resendMsgId = resendResult?.messages?.[0]?.id || null;
            const d = plainNode.data || {};
            await WhatsAppMessage.create({
              userId: companyAdminId, to: fromPhone, from: phoneNumberId, phoneNumberId,
              direction: "outgoing", messageType: "interactive", conversationId: fromPhone,
              messageTimestamp: new Date(), metaMessageId: resendMsgId, status: "sent",
              content: { text: d.body || "", interactive: { type: plainNode.type === "interactiveList" ? "list" : "button" } },
            }).catch(() => {});
            await pushWsMessageToUser(companyAdminId.toString(), {
              type: "whatsapp_message",
              message: { from: fromPhone, id: resendMsgId || `resend_${Date.now()}`, type: "interactive",
                direction: "outgoing", text: d.body || "", senderName: "Automation", status: "sent" },
            }).catch(() => {});
          }
          const hintResult = await sendWabaMessage(phoneNumberId, accessToken, fromPhone, {
            type: "text", text: { body: "Please select one of the options above." },
          }).catch(() => null);
          const hintMsgId = hintResult?.messages?.[0]?.id || null;
          await WhatsAppMessage.create({
            userId: companyAdminId, to: fromPhone, from: phoneNumberId, phoneNumberId,
            direction: "outgoing", messageType: "text", conversationId: fromPhone,
            messageTimestamp: new Date(), metaMessageId: hintMsgId, status: "sent",
            content: { text: "Please select one of the options above." },
          }).catch(() => {});
          await pushWsMessageToUser(companyAdminId.toString(), {
            type: "whatsapp_message",
            message: { from: fromPhone, id: hintMsgId || `hint_${Date.now()}`, type: "text",
              direction: "outgoing", text: "Please select one of the options above.", senderName: "Automation", status: "sent" },
          }).catch(() => {});
        }
      } catch (e) {
        console.error("[flowEngine] failed to resend buttons:", e.message);
      }
      session.lastActivityAt = new Date();
      await session.save();
      return;
    }

    // If current node is captureInput, save the user's reply to the chosen field
    if (currentNode?.type === "captureInput") {
      const captureField = currentNode.data?.field;
      const rejectionOverride = currentNode.data?.rejectionMessage?.trim();
      console.log(`[captureInput] node hit — field="${captureField}" userAnswer="${userAnswer}" nodeId=${currentNode.id}`);

      // SKIP keyword — user types "skip" (case-insensitive) to skip this field and advance
      if (userAnswer && userAnswer.trim().toLowerCase() === "skip") {
        console.log(`[captureInput] user typed SKIP — skipping field="${captureField}" and advancing`);
        const retryKey = `__retry_${currentNode.id}`;
        if (session.variables && session.variables.has(retryKey)) {
          session.variables.delete(retryKey);
          session.markModified("variables");
        }
        // Fall through to advance the flow (no save, no return)
      } else {

      let saveResult = { ok: true };

      if (captureField === "attachment") {
        const mediaUrl = messageContent?.mediaUrl;
        if (mediaUrl) {
          const fileSize = messageContent?.fileSize || 0;
          const maxSizeMB = currentNode.data?.maxSizeMB;
          if (maxSizeMB && fileSize > maxSizeMB * 1024 * 1024) {
            console.warn(`[captureInput] attachment REJECTED — size=${fileSize}B exceeds limit=${maxSizeMB}MB`);
            saveResult = { ok: false, message: rejectionOverride || `File too large. Maximum allowed size is ${maxSizeMB} MB.` };
          } else {
            saveResult = await saveCapturedField(session, "attachment", mediaUrl, {
              fileName: messageContent?.fileName || `attachment_${Date.now()}`,
              fileSize,
              mimeType: messageContent?.mimeType || "",
            });
          }
        } else {
          console.warn(`[captureInput] attachment field — no mediaUrl in message type=${messageType}`);
          saveResult = { ok: false, message: rejectionOverride || "Please send an image, document, or video." };
        }
      } else if (userAnswer) {
        saveResult = await saveCapturedField(session, captureField, userAnswer, {}, {
          minLength: currentNode.data?.minLength,
          maxLength: currentNode.data?.maxLength,
          validationPattern: currentNode.data?.validationPattern,
          validationError: currentNode.data?.validationError,
        }, { skipNotesField: !!flow.saveSummaryNote });
      } else {
        console.warn("[captureInput] no userAnswer extracted — message type:", messageType);
        saveResult = { ok: false, message: rejectionOverride || "Could not read your reply. Please try again." };
      }

      // If node has varName, also store answer in session variables so later
      // nodes can reference it via {{varName}}. Works for all users — optional field.
      if (saveResult.ok) {
        const varName = currentNode.data?.varName?.trim();
        const capturedValue = captureField === "attachment"
          ? (messageContent?.mediaUrl || "")
          : (userAnswer || "");
        if (varName && capturedValue) {
          if (!session.variables) session.variables = new Map();
          session.variables.set(varName, String(capturedValue));
          session.markModified("variables");
          console.log(`[captureInput] saved session var "${varName}"="${capturedValue}"`);
        }
      }

      // Send rejection message back to user if save failed
      if (!saveResult.ok) {
        const retryKey = `__retry_${currentNode.id}`;
        if (!session.variables) session.variables = new Map();
        const prevRetries = Number(session.variables.get(retryKey) || 0);
        const newRetries = prevRetries + 1;

        if (newRetries >= 3) {
          // Max retries reached — clear counter, skip saving, advance flow
          session.variables.delete(retryKey);
          session.markModified("variables");
          console.log(`[captureInput] max retries reached for field="${captureField}" nodeId=${currentNode.id} — skipping field and advancing`);
        } else {
          // Still have retries — send rejection and stay on node
          session.variables.set(retryKey, String(newRetries));
          session.markModified("variables");
          const errorMsg = rejectionOverride || saveResult.message || "Could not save your reply. Please try again.";
          console.log(`[captureInput] rejection attempt ${newRetries}/3 — field="${captureField}" msg="${errorMsg}"`);
          try {
            const companyAdmin = await User.findById(session.companyAdmin).select("whatsappWaba").lean();
            const { phoneNumberId, accessToken } = companyAdmin?.whatsappWaba || {};
            if (phoneNumberId && accessToken) {
              await sendWabaMessage(phoneNumberId, accessToken, session.contactPhone, {
                type: "text",
                text: { body: errorMsg },
              });
            } else {
              console.warn("[captureInput] missing WABA credentials — cannot send rejection message");
            }
          } catch (sendErr) {
            console.error("[captureInput] failed to send rejection message:", sendErr.message);
          }
          session.lastActivityAt = new Date();
          await session.save();
          return;
        }
      } else {
        // Successful save — clear any retry counter for this node
        const retryKey = `__retry_${currentNode.id}`;
        if (session.variables && session.variables.has(retryKey)) {
          session.variables.delete(retryKey);
          session.markModified("variables");
        }
      }

      } // end of SKIP else block
    }

    // ── Questionnaire handling ────────────────────────────────────
    if (currentNode?.type === "questionnaire") {
      const questions = currentNode.data?.questions || [];
      const state = session.questionnaireState;

      const companyAdmin = await User.findById(companyAdminId).select("whatsappWaba").lean();
      const { phoneNumberId, accessToken } = companyAdmin?.whatsappWaba || {};
      const sendQ = async (text) => {
        if (phoneNumberId && accessToken) {
          const qResult = await sendWabaMessage(phoneNumberId, accessToken, fromPhone, {
            type: "text", text: { body: text },
          }).catch(e => { console.error("[questionnaire] send error:", e.message); return null; });
          const qMsgId = qResult?.messages?.[0]?.id || null;
          await WhatsAppMessage.create({
            userId: companyAdminId, to: fromPhone, from: phoneNumberId,
            phoneNumberId, direction: "outgoing", messageType: "text",
            conversationId: fromPhone, messageTimestamp: new Date(),
            metaMessageId: qMsgId, status: "sent", content: { text },
          }).catch(e => console.error("[questionnaire] WhatsAppMessage.create failed:", e.message));
          await pushWsMessageToUser(companyAdminId.toString(), {
            type: "whatsapp_message",
            message: {
              from: fromPhone, id: qMsgId || `q_${Date.now()}`,
              type: "text", direction: "outgoing", text,
              senderName: "Automation", status: "sent",
            },
          });
        }
      };

      // State mismatch or missing — re-init
      if (!state || state.nodeId !== currentNode.id || !questions.length) {
        if (questions.length) {
          session.questionnaireState = { nodeId: currentNode.id, questionIndex: 0, retryCount: 0 };
          session.markModified("questionnaireState");
          await session.save();
          await sendQ(questions[0].text);
        } else {
          await advanceSession(session, flow, currentNode, null);
        }
        return;
      }

      const currentQ = questions[state.questionIndex];
      if (!currentQ) {
        // Index out of bounds — complete
        session.questionnaireState = null;
        session.markModified("questionnaireState");
        await session.save();
        await advanceSession(session, flow, currentNode, null);
        return;
      }

      console.log(`[questionnaire] q=${state.questionIndex}/${questions.length - 1} field="${currentQ.field}" retry=${state.retryCount} answer="${userAnswer}"`);

      let saveResult = { ok: true };
      if (userAnswer) {
        saveResult = await saveCapturedField(session, currentQ.field, userAnswer);
      } else {
        saveResult = { ok: false, message: "Please send a valid reply." };
      }

      if (!saveResult.ok) {
        const retryCount = (state.retryCount || 0) + 1;

        if (retryCount >= 3) {
          // Skip this question after 3 failed attempts
          console.log(`[questionnaire] max retries for q=${state.questionIndex} — skipping`);
          const nextIndex = state.questionIndex + 1;
          if (nextIndex >= questions.length) {
            session.questionnaireState = null;
            session.markModified("questionnaireState");
            await session.save();
            await advanceSession(session, flow, currentNode, null);
            return;
          }
          session.questionnaireState = { nodeId: currentNode.id, questionIndex: nextIndex, retryCount: 0 };
          session.markModified("questionnaireState");
          session.lastActivityAt = new Date();
          await session.save();
          await sendQ(questions[nextIndex].text);
          return;
        }

        // Retry — send rejection + re-ask same question
        const errorMsg = currentQ.rejectionMessage?.trim() || saveResult.message || "Invalid input. Please try again.";
        session.questionnaireState = { nodeId: currentNode.id, questionIndex: state.questionIndex, retryCount };
        session.markModified("questionnaireState");
        session.lastActivityAt = new Date();
        await session.save();
        await sendQ(errorMsg);
        await sendQ(currentQ.text);
        return;
      }

      // Success — record answer, then move to next question or complete
      if (userAnswer) {
        session.answers.push({
          nodeId: currentNode.id,
          nodeType: "questionnaire",
          question: currentQ.text || "",
          answer: userAnswer,
          answeredAt: new Date(),
        });
      }
      const nextIndex = state.questionIndex + 1;
      if (nextIndex >= questions.length) {
        session.questionnaireState = null;
        session.markModified("questionnaireState");
        session.lastActivityAt = new Date();
        await session.save();
        await advanceSession(session, flow, currentNode, null);
        return;
      }
      session.questionnaireState = { nodeId: currentNode.id, questionIndex: nextIndex, retryCount: 0 };
      session.markModified("questionnaireState");
      session.lastActivityAt = new Date();
      await session.save();
      await sendQ(questions[nextIndex].text);
      return;
    }

    // ── CSAT reply ─────────────────────────────────────────────────────────────
    if (currentNode?.type === "csat") {
      console.log(`[csat] reply handler — messageType=${messageType} interactiveId=${messageContent?.interactiveId || "none"} buttonId=${buttonId || "none"}`);

      // Text guard: user sent text while waiting for list reply → resend the CSAT list
      if (messageType !== "interactive") {
        console.log(`[csat] text received while waiting for list reply — resending CSAT list to ${fromPhone}`);
        try {
          const cadmin = await User.findById(companyAdminId).select("whatsappWaba").lean();
          const { phoneNumberId: pid, accessToken: at } = cadmin?.whatsappWaba || {};
          if (pid && at) {
            const d = currentNode.data || {};
            const vars = await buildVariablesMap(session);
            const qt = resolveVariables(d.question || "How would you rate your experience?", vars);
            const csatResendPayload = {
              type: "interactive",
              interactive: {
                type: "list",
                body: { text: qt },
                action: {
                  button: "Rate Now",
                  sections: [{ title: "Select your rating", rows: [
                    { id: "csat_5", title: "⭐⭐⭐⭐⭐ Excellent (5)" },
                    { id: "csat_4", title: "⭐⭐⭐⭐ Good (4)" },
                    { id: "csat_3", title: "⭐⭐⭐ Average (3)" },
                    { id: "csat_2", title: "⭐⭐ Below average (2)" },
                    { id: "csat_1", title: "⭐ Poor (1)" },
                  ]}],
                },
              },
            };
            const resendResult = await sendWabaMessage(pid, at, fromPhone, csatResendPayload).catch(e => { console.error("[csat] resend failed:", e.message); return null; });
            const resendMsgId = resendResult?.messages?.[0]?.id || null;
            await WhatsAppMessage.create({
              userId: companyAdminId, to: fromPhone, from: pid, phoneNumberId: pid,
              direction: "outgoing", messageType: "interactive", conversationId: fromPhone,
              messageTimestamp: new Date(), metaMessageId: resendMsgId, status: "sent",
              content: { text: qt, interactive: { type: "list" } },
            }).catch(() => {});
            await pushWsMessageToUser(companyAdminId.toString(), {
              type: "whatsapp_message",
              message: { from: fromPhone, id: resendMsgId || `csat_resend_${Date.now()}`, type: "interactive",
                direction: "outgoing", text: qt, senderName: "Automation", status: "sent" },
            }).catch(() => {});
          }
        } catch (e) {
          console.error("[csat] resend error:", e.message);
        }
        session.lastActivityAt = new Date();
        await session.save();
        return;
      }

      const ratingId = messageContent?.interactiveId ||
                       messageContent?.interactive?.list_reply?.id ||
                       buttonId;
      console.log(`[csat] ratingId=${ratingId}`);
      if (ratingId?.startsWith("csat_")) {
        const rating = parseInt(ratingId.slice(5));
        if (rating >= 1 && rating <= 5) {
          const CsatRating = require("../models/CsatRating");
          await CsatRating.create({
            companyAdmin: companyAdminId,
            flowId: flow._id,
            flowName: flow.name,
            sessionId: session._id,
            contactPhone: fromPhone,
            rating,
          }).catch(() => {});
          console.log(`[csat] rating=${rating} saved for ${fromPhone}`);
          const ratingLabels = { 5: "Excellent", 4: "Good", 3: "Average", 2: "Below average", 1: "Poor" };
          session.answers.push({
            nodeId: currentNode.id,
            nodeType: "csat",
            question: currentNode.data?.question || "How would you rate your experience?",
            answer: `${rating}/5 — ${ratingLabels[rating] || ""}`,
            answeredAt: new Date(),
          });
          session.lastActivityAt = new Date();
          await session.save();
        }
        await advanceSession(session, flow, currentNode, null);
        return;
      }
      session.lastActivityAt = new Date();
      await session.save();
      return;
    }

    // ── Location reply ──────────────────────────────────────────────────────────
    if (currentNode?.type === "locationRequest") {
      if (messageType === "location") {
        const { latitude, longitude } = messageContent?.location || {};
        if (latitude && longitude) {
          const rec = await resolveContactModel(fromPhone, companyAdminId).catch(() => null);
          if (rec) {
            const locationNote = `Location: ${latitude}, ${longitude}`;
            await rec.model.findByIdAndUpdate(
              rec.recordId,
              [{ $set: { notes: { $concat: [
                { $ifNull: ["$notes", ""] },
                { $cond: [{ $gt: [{ $strLenCP: { $ifNull: ["$notes", ""] } }, 0] }, "\n", ""] },
                locationNote,
              ] } } }]
            ).catch(() => {});
            console.log(`[locationRequest] coordinates saved: ${latitude}, ${longitude} for ${fromPhone}`);
          }
          session.answers.push({
            nodeId: currentNode.id,
            nodeType: "locationRequest",
            question: currentNode.data?.message || "Location",
            answer: `${latitude}, ${longitude}`,
            answeredAt: new Date(),
          });
          session.lastActivityAt = new Date();
          await session.save();
        }
        await advanceSession(session, flow, currentNode, null);
        return;
      }
      session.lastActivityAt = new Date();
      await session.save();
      return;
    }

    // Advance to next node based on button id (for branching) or just next
    await advanceSession(session, flow, currentNode, buttonId || userAnswer);
    return;
  }

  // 2. No active session — check Basic Replies
  await handleBasicReply(companyAdminId, fromPhone, messageContent);

  // 3. Check keyword flow trigger
  const msgText = messageContent?._msgText || messageContent?.text?.body || messageContent?.text || "";
  let flowStarted = false;
  if (msgText) {
    flowStarted = await checkFlowKeywordTrigger(companyAdminId, fromPhone, msgText, senderName);
  }

  // 4. If no keyword flow started, check campaign reply trigger
  if (!flowStarted) {
    await checkCampaignReplyTrigger(companyAdminId, fromPhone, messageContent, senderName);
  }
};

/* ─────────────────────────────────────────────
   BASIC REPLY HANDLER
───────────────────────────────────────────── */
const handleBasicReply = async (companyAdminId, fromPhone, messageContent) => {
  const msgText = (messageContent?._msgText || messageContent?.text?.body || messageContent?.text || "").trim().toLowerCase();
  console.log(`[basicReply] companyAdminId=${companyAdminId} from=${fromPhone} msgText="${msgText}"`);
  if (!msgText) { console.log("[basicReply] empty msgText — skip"); return; }

  const replies = await WabaBasicReply.find({ companyAdmin: companyAdminId, isActive: true });
  console.log(`[basicReply] found ${replies.length} active rules for companyAdmin ${companyAdminId}`);

  let matched = null;
  for (const reply of replies) {
    const trigger = reply.trigger.trim().toLowerCase();
    console.log(`[basicReply] checking rule "${reply.name}": trigger="${trigger}" criteria="${reply.matchCriteria}"`);
    if (reply.matchCriteria === "exact" && msgText === trigger) { matched = reply; break; }
    if (reply.matchCriteria === "contains" && msgText.includes(trigger)) { matched = reply; break; }
  }

  if (!matched) { console.log(`[basicReply] no rule matched for "${msgText}"`); return; }
  console.log(`[basicReply] matched rule "${matched.name}"`);

  // Check business hours
  if (matched.businessHours?.enabled) {
    const now = new Date();
    const currentDay = now.toLocaleDateString("en-US", { weekday: "short" });
    const currentTime = now.toTimeString().slice(0, 5);
    console.log(`[basicReply] businessHours check: day=${currentDay} time=${currentTime}`);
    if (!matched.businessHours.days.includes(currentDay)) { console.log("[basicReply] outside business days"); return; }
    if (currentTime < matched.businessHours.startTime || currentTime > matched.businessHours.endTime) { console.log("[basicReply] outside business hours"); return; }
  }

  const companyAdmin = await User.findById(companyAdminId);
  const { phoneNumberId, accessToken } = companyAdmin?.whatsappWaba || {};
  console.log(`[basicReply] phoneNumberId=${phoneNumberId} accessToken=${accessToken ? "exists" : "MISSING"}`);
  if (!phoneNumberId || !accessToken) { console.log("[basicReply] missing waba credentials — cannot send"); return; }

  for (const response of matched.responses) {
    let payload;
    if (response.type === "text") {
      payload = { type: "text", text: { body: response.text } };
    } else {
      payload = {
        type: response.type,
        [response.type]: { link: response.mediaUrl, ...(response.caption ? { caption: response.caption } : {}) },
      };
    }
    console.log(`[basicReply] sending response type=${response.type} to ${fromPhone}`);
    try {
      const result = await sendWabaMessage(phoneNumberId, accessToken, fromPhone, payload);
      console.log("[basicReply] sent OK");

      // Save outgoing message to DB so it appears in chat
      const metaMessageId = result?.messages?.[0]?.id || null;
      await WhatsAppMessage.create({
        userId: companyAdminId,
        phoneNumberId,
        conversationId: fromPhone,
        direction: "outgoing",
        from: phoneNumberId,
        to: fromPhone,
        messageType: response.type,
        content: response.type === "text"
          ? { text: response.text }
          : { mediaUrl: response.mediaUrl, caption: response.caption || "" },
        metaMessageId,
        status: "sent",
        messageTimestamp: new Date(),
      }).catch((e) => console.error("[basicReply] DB save failed:", e.message));

      // Push real-time WebSocket event so the auto-reply appears in the chat immediately
      const wsMessage = {
        type: "whatsapp_message",
        message: {
          from: fromPhone,
          id: metaMessageId || `auto_${Date.now()}`,
          type: response.type,
          direction: "outgoing",
          text: response.type === "text" ? response.text : undefined,
          senderName: "Agent",
          timestamp: String(Math.floor(Date.now() / 1000)),
        },
      };
      await pushWsMessageToUser(companyAdminId, wsMessage);
      console.log("[basicReply] WS push done for outgoing auto-reply");

      // Update chat last message timestamp
      await User.findOneAndUpdate(
        { _id: companyAdminId, "whatsappWaba.chats.chatNumber": fromPhone },
        { $set: { "whatsappWaba.chats.$.lastOutgoingTime": new Date() } }
      ).catch(() => {});

    } catch (e) {
      console.error("[basicReply] send failed:", e.response?.data || e.message);
    }
  }
};

/* ─────────────────────────────────────────────
   KEYWORD TRIGGER FOR FULL FLOWS
───────────────────────────────────────────── */
const checkFlowKeywordTrigger = async (companyAdminId, fromPhone, msgText, senderName = "") => {
  const flows = await WabaFlow.find({ companyAdmin: companyAdminId, isActive: true });

  for (const flow of flows) {
    const triggerNode = flow.nodes.find((n) => n.type === "trigger");
    if (!triggerNode) continue;
    const { triggerType, keyword, matchCriteria } = triggerNode.data || {};
    if (triggerType !== "keyword" || !keyword) continue;

    const keywords = keyword.split(",").map(k => k.trim().toLowerCase()).filter(Boolean);
    const msg = msgText.trim().toLowerCase();
    const matches = keywords.some(kw => matchCriteria === "exact" ? msg === kw : msg.includes(kw));
    if (!matches) continue;

    console.log(`[flowEngine:keyword] matched flow="${flow.name}" keyword="${keyword}" msg="${msgText}" phone=${fromPhone}`);
    await startFlowSession(flow, companyAdminId, fromPhone, senderName);
    return true;
  }
  return false;
};

/* ─────────────────────────────────────────────
   CAMPAIGN REPLY TRIGGER
   Fires when a contact replies to (or messages after receiving) a campaign.
   Two signals checked in order:
     1. context.id matches a campaign messageRef.metaMessageId  (explicit reply-to)
     2. contact's phone appears in a campaign messageRef within the last 7 days
───────────────────────────────────────────── */
const checkCampaignReplyTrigger = async (companyAdminId, fromPhone, messageContent, senderName = "") => {
  const contextMsgId = messageContent?._raw?.context?.id || null;

  const companyAdmin = await User.findById(companyAdminId).select("campaigns").lean();
  if (!companyAdmin?.campaigns?.length) return false;

  const cutoff7d = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  let isCampaignReply = false;

  for (const campaign of companyAdmin.campaigns) {
    if (!campaign.messageRefs?.length) continue;

    // Signal 1: explicit WhatsApp reply-to a campaign message (most precise)
    if (contextMsgId) {
      const directReply = campaign.messageRefs.find((r) => r.metaMessageId === contextMsgId);
      if (directReply) { isCampaignReply = true; break; }
    }

    // Signal 2: contact received this campaign within 7 days (ObjectId timestamp)
    try {
      const campaignTs = campaign.campaignId?.getTimestamp
        ? campaign.campaignId.getTimestamp()
        : (campaign.campaignId ? new Date(parseInt(campaign.campaignId.toString().slice(0, 8), 16) * 1000) : null);
      if (campaignTs && campaignTs < cutoff7d) continue;
    } catch (_) { /* campaignId not an ObjectId — skip time check */ }

    const receivedCampaign = campaign.messageRefs.find((r) => r.chatNumber === fromPhone);
    if (receivedCampaign) { isCampaignReply = true; break; }
  }

  if (!isCampaignReply) return false;
  console.log(`[flowEngine:campaignReply] campaign reply detected from=${fromPhone} contextId=${contextMsgId || "none"}`);

  // Find first active flow with campaignReply trigger
  const flows = await WabaFlow.find({ companyAdmin: companyAdminId, isActive: true });
  for (const flow of flows) {
    const triggerNode = flow.nodes.find((n) => n.type === "trigger");
    if (triggerNode?.data?.triggerType !== "campaignReply") continue;
    console.log(`[flowEngine:campaignReply] starting flow "${flow.name}" for ${fromPhone}`);
    await startFlowSession(flow, companyAdminId, fromPhone, senderName);
    return true;
  }

  console.log("[flowEngine:campaignReply] campaign reply detected but no active campaignReply flow found");
  return false;
};

/* ─────────────────────────────────────────────
   START A FLOW SESSION
───────────────────────────────────────────── */
const startFlowSession = async (flow, companyAdminId, phone, senderName = "", initialVariables = {}) => {
  // Cancel any pending drip schedules before killing old sessions
  const sessionsWithDrips = await WabaFlowSession.find({
    companyAdmin: companyAdminId,
    contactPhone: phone,
    status: "active",
    dripScheduleNames: { $exists: true, $ne: [] },
  });
  if (sessionsWithDrips.length) {
    const { deleteDripSchedule } = require("./awsScheduler");
    for (const oldSession of sessionsWithDrips) {
      for (const scheduleName of oldSession.dripScheduleNames || []) {
        await deleteDripSchedule(scheduleName).catch(() => {});
      }
    }
  }

  // Kill existing active sessions
  await WabaFlowSession.updateMany(
    { companyAdmin: companyAdminId, contactPhone: phone, status: "active" },
    { status: "timeout" }
  );

  const triggerNode = flow.nodes.find((n) => n.type === "trigger");
  const firstEdge = flow.edges.find((e) => e.source === triggerNode?.id);
  const firstNodeId = firstEdge?.target;
  console.log(`[flowEngine:startSession] flow="${flow.name}" firstNodeId=${firstNodeId || "NONE"} phone=${phone}`);
  if (!firstNodeId) return;

  const session = await WabaFlowSession.create({
    flow: flow._id,
    companyAdmin: companyAdminId,
    contactPhone: phone,
    currentNodeId: firstNodeId,
    status: "active",
    ...(Object.keys(initialVariables).length ? { variables: new Map(Object.entries(initialVariables)) } : {}),
  });

  // Ensure a contact record exists so action nodes (addToGroup, updateContact, etc.) have a record to write to
  const existing = await resolveContactModel(phone, companyAdminId);
  const displayName = senderName || phone;
  if (!existing) {
    const digits = phone.replace(/\D/g, "");
    const newLeadId = new mongoose.Types.ObjectId();
    console.log("[flowEngine] creating new lead with contact_id:", newLeadId.toString());
    // If email was passed via initialVariables (e.g. newCompanyAdmin trigger),
    // save it to the Lead so {{email}} resolves correctly in all nodes.
    // Guard: only set emailAddresses if value is present — no change for companyAdmin flows.
    const regEmail = initialVariables?.reg_email || "";
    await Lead.create({
      _id: newLeadId,
      contact_id: newLeadId,
      phoneNumbers: [{ number: digits }],
      createdBy: companyAdminId,
      firstname: displayName,
      isWabaChat: true,
      ...(regEmail ? { emailAddresses: [regEmail] } : {}),
      activities: [{ action: "Lead created", type: "whatsapp", title: `Contact created by WhatsApp automation: ${flow.name}`, description: `New lead auto-created from WhatsApp message`, timestamp: new Date() }],
    });
  } else {
    const RecordModel = existing.type === "contact" ? Contact : Lead;
    if (existing.type === "contact" && senderName) {
      await Contact.updateOne(
        { _id: existing.recordId, $or: [{ firstname: { $in: [phone, phone.replace(/\D/g, "")] } }, { firstname: { $exists: false } }, { firstname: "" }] },
        { $set: { firstname: senderName } }
      );
    }
    // Backfill contact_id if missing (covers automation-created records pre-fix)
    const existingRecord = await RecordModel.findById(existing.recordId).select("contact_id").lean();
    if (!existingRecord?.contact_id) {
      await RecordModel.updateOne({ _id: existing.recordId }, { $set: { contact_id: existing.recordId } });
      console.log("[flowEngine] backfilled contact_id for record:", existing.recordId.toString());
    }
    // Log flow trigger as activity on existing contact
    await RecordModel.findOneAndUpdate(
      { _id: existing.recordId },
      { $push: { activities: { action: "Flow triggered", type: "whatsapp", title: `WhatsApp automation triggered: ${flow.name}`, description: `Message matched keyword trigger for automation flow`, timestamp: new Date() } } }
    );
  }

  await executeNode(session, flow, null);
};

/* ─────────────────────────────────────────────
   BUILD AUTOMATION SUMMARY NOTE
───────────────────────────────────────────── */
const buildSummaryNote = (session, flow) => {
  const answers = session.answers || [];
  if (!answers.length) return null;

  const pad = (n) => String(n).padStart(2, "0");
  const d = new Date();
  const dateStr = `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;

  const statusLabel = { completed: "Completed", timeout: "Timed out", cancelled: "Cancelled by user", error: "Error" }[session.status] || session.status;

  const lines = [
    `🤖 Automation Summary — ${dateStr}`,
    `Flow: ${flow.name}`,
    `Status: ${statusLabel}`,
    `────────────────────────────`,
  ];

  for (const ans of answers) {
    const node = (flow.nodes || []).find(n => n.id === ans.nodeId);
    const nodeData = node?.data || {};
    let label = "";

    if (ans.nodeType === "captureInput") {
      const field = nodeData.field || "";
      // For named fields (except notes), use the human label — e.g. "Name", "Email"
      // For notes and unlabelled fields, prefer the question text the bot actually asked
      if (FIELD_LABELS[field] && field !== "notes") {
        label = FIELD_LABELS[field];
      } else {
        const q = (ans.question || nodeData.question || nodeData.message || "")
          .split("\n")[0].replace(/[*_~`]/g, "").trim();
        label = q.slice(0, 60) || FIELD_LABELS[field] || "Input";
      }
    } else if (["interactiveList", "interactiveButtons"].includes(ans.nodeType)) {
      const nodeName = nodeData.nodeName?.trim();
      if (nodeName) {
        label = nodeName;
      } else {
        const body = (ans.question || nodeData.body || "")
          .split("\n")[0].replace(/[*_~`👋🤖🛠️📦💰📅🔧👤🏢🚀🏦💻]/g, "").trim();
        label = body.slice(0, 50) || "Selection";
      }
    } else if (ans.nodeType === "waFlow") {
      label = nodeData.header || nodeData.body?.split("\n")[0]?.replace(/[*_~`]/g, "").trim() || "Form Submission";
    } else if (ans.nodeType === "questionnaire") {
      const q = (ans.question || "").split("\n")[0].replace(/[*_~`]/g, "").trim();
      label = q.slice(0, 50) || "Answer";
    } else if (ans.nodeType === "csat") {
      label = "Satisfaction Rating";
    } else if (ans.nodeType === "locationRequest") {
      label = "Location";
    } else {
      const q = (ans.question || "").split("\n")[0].replace(/[*_~`]/g, "").trim();
      label = q.slice(0, 50) || ans.nodeType;
    }

    lines.push(`${label}: ${ans.answer}`);
  }

  return lines.join("\n");
};

/* ─────────────────────────────────────────────
   END SESSION + SAVE SUBMISSION
───────────────────────────────────────────── */
const endSession = async (session, flow, status) => {
  session.status = status;
  session.completedAt = new Date();
  await session.save();

  // Resolve contact/lead
  const rec = await resolveContactModel(session.contactPhone, session.companyAdmin);

  // Save single summary note if flow has saveSummaryNote enabled
  if (flow.saveSummaryNote && rec) {
    try {
      const summaryText = buildSummaryNote(session, flow);
      if (summaryText) {
        const RecordModel = rec.type === "contact" ? Contact : Lead;
        await RecordModel.findOneAndUpdate(
          { _id: rec.recordId },
          { $push: { tasks: {
            task_id: new mongoose.Types.ObjectId(),
            taskDescription: summaryText,
            taskDueDate: null,
            taskDueTime: null,
            taskIsCompleted: false,
            createdAt: new Date(),
          }}}
        );
        console.log(`[endSession] summary note saved for ${rec.type} id=${rec.recordId} flow="${flow.name}"`);
      }
    } catch (e) {
      console.error("[endSession] summary note save failed:", e.message);
    }
  }

  // Save submission (Option C)
  await WabaFlowSubmission.create({
    flow: flow._id,
    session: session._id,
    companyAdmin: session.companyAdmin,
    flowName: flow.name,
    contactPhone: session.contactPhone,
    contactId: rec?.recordId || null,
    contactType: rec?.type || "unknown",
    answers: session.answers,
    status,
    completedAt: new Date(),
  }).catch((e) => console.error("[endSession] WabaFlowSubmission.create failed:", e.message));
};

/* ─────────────────────────────────────────────
   TIMEOUT CRON — call from a scheduled job
───────────────────────────────────────────── */
const timeoutStaleSessions = async () => {
  const now = new Date();
  const activeSessions = await WabaFlowSession.find({ status: "active" });

  for (const session of activeSessions) {
    // Skip sessions waiting for a drip that hasn't fired yet
    if (session.dripScheduledAt && session.dripScheduledAt > now) continue;

    const flow = await WabaFlow.findById(session.flow);
    if (!flow) continue;

    const timeoutHours   = flow.timeoutHours   ?? 24;
    const timeoutMinutes = flow.timeoutMinutes  ?? 0;
    const timeoutMs = ((timeoutHours * 60) + timeoutMinutes) * 60 * 1000;
    if (timeoutMs <= 0) continue;

    const cutoff = new Date(now.getTime() - timeoutMs);
    if (session.lastActivityAt >= cutoff) continue;

    // Send configured timeout reply before ending session
    if (flow.timeoutReply?.trim()) {
      try {
        const companyAdmin = await User.findById(session.companyAdmin).select("whatsappWaba").lean();
        const { phoneNumberId, accessToken } = companyAdmin?.whatsappWaba || {};
        if (phoneNumberId && accessToken) {
          await sendWabaMessage(phoneNumberId, accessToken, session.contactPhone, {
            type: "text",
            text: { body: flow.timeoutReply.trim() },
          }).catch(e => console.error("[flowEngine:timeout] send failed:", e.message));
        }
      } catch (e) {
        console.error("[flowEngine:timeout] failed to send timeout reply:", e.message);
      }
    }

    await endSession(session, flow, "timeout");
  }
};

/* ─────────────────────────────────────────────
   NEW CONTACT TRIGGER
───────────────────────────────────────────── */
const triggerNewContactFlows = async (companyAdminId, phone) => {
  const flows = await WabaFlow.find({ companyAdmin: companyAdminId, isActive: true });
  for (const flow of flows) {
    const triggerNode = flow.nodes.find((n) => n.type === "trigger");
    if (triggerNode?.data?.triggerType === "newContact") {
      await startFlowSession(flow, companyAdminId, phone);
      break;
    }
  }
};

/* ─────────────────────────────────────────────
   EXECUTE A DRIP NODE — called by EventBridge
───────────────────────────────────────────── */
const executeDripNode = async (sessionId, nodeId) => {
  const session = await WabaFlowSession.findById(sessionId);
  if (!session || session.status !== "active" || session.currentNodeId !== nodeId) {
    console.log(`[drip] skip — session=${sessionId} status=${session?.status} currentNode=${session?.currentNodeId} expected=${nodeId}`);
    return;
  }
  const flow = await WabaFlow.findById(session.flow);
  if (!flow) { console.error("[drip] flow not found for session:", sessionId); return; }

  const node = flow.nodes.find(n => n.id === nodeId);
  if (!node || node.type !== "drip") { console.error("[drip] node not found or wrong type:", nodeId); return; }

  const companyAdmin = await User.findById(session.companyAdmin).select("whatsappWaba").lean();
  const { phoneNumberId, accessToken } = companyAdmin?.whatsappWaba || {};

  if (phoneNumberId && accessToken && node.data?.message) {
    const variables = await buildVariablesMap(session);
    const message = resolveVariables(node.data.message, variables);
    const metaResult = await sendWabaMessage(phoneNumberId, accessToken, session.contactPhone, {
      type: "text",
      text: { body: message },
    }).catch(e => { console.error("[drip] send failed:", e.message); return null; });

    await WhatsAppMessage.create({
      userId: session.companyAdmin, to: session.contactPhone, from: phoneNumberId, phoneNumberId,
      direction: "outgoing", messageType: "text", conversationId: session.contactPhone,
      messageTimestamp: new Date(), metaMessageId: metaResult?.messages?.[0]?.id || null,
      status: "sent", content: { text: message },
    }).catch(() => {});

    await pushWsMessageToUser(session.companyAdmin.toString(), {
      type: "whatsapp_message",
      message: {
        from: session.contactPhone,
        id: metaResult?.messages?.[0]?.id || `drip_${Date.now()}`,
        type: "text",
        direction: "outgoing",
        text: message,
        senderName: "Automation",
        timestamp: String(Math.floor(Date.now() / 1000)),
      },
    }).catch(() => {});
  }

  // Clear drip tracking for this node
  session.dripScheduledAt = null;
  session.dripScheduleNames = (session.dripScheduleNames || []).filter(n => !n.endsWith(nodeId));
  session.markModified("dripScheduleNames");

  await advanceSession(session, flow, node, null);
};

/* ─────────────────────────────────────────────
   NEW COMPANY ADMIN REGISTRATION TRIGGER
   Called (fire-and-forget) from signupWithEmail
───────────────────────────────────────────── */
const checkNewRegistrationFlows = async (userData = {}) => {
  const { phone, firstname = "", email = "" } = userData;
  if (!phone) {
    console.log("[flowEngine:newCompanyAdmin] no phone — skipping");
    return;
  }
  // Search ALL active newCompanyAdmin flows across every account (superAdmin + companyAdmin like info@voycell.com)
  const flows = await WabaFlow.find({ isActive: true });
  let fired = 0;
  for (const flow of flows) {
    const triggerNode = flow.nodes.find((n) => n.type === "trigger");
    if (triggerNode?.data?.triggerType !== "newCompanyAdmin") continue;
    // Verify flow owner has WABA credentials
    const owner = await User.findById(flow.companyAdmin).select("whatsappWaba role").lean();
    const hasWaba = !!(owner?.whatsappWaba?.phoneNumberId && owner?.whatsappWaba?.accessToken);
    console.log(`[flowEngine:newCompanyAdmin] flow="${flow.name}" owner=${flow.companyAdmin} role=${owner?.role} hasWaba=${hasWaba}`);
    if (!hasWaba) continue;
    await startFlowSession(flow, flow.companyAdmin, phone, firstname, {
      reg_firstname: firstname,
      reg_email:     email,
      reg_phone:     phone,
    });
    fired++;
  }
  if (!fired) console.log("[flowEngine:newCompanyAdmin] no active newCompanyAdmin flows with WABA credentials found");
};

const executeDelayNode = async (sessionId, nodeId) => {
  const session = await WabaFlowSession.findById(sessionId);
  if (!session || session.status !== "active" || session.currentNodeId !== nodeId) {
    console.log(`[delay] skip — session=${sessionId} status=${session?.status} currentNode=${session?.currentNodeId} expected=${nodeId}`);
    return;
  }
  const flow = await WabaFlow.findById(session.flow);
  if (!flow) { console.error("[delay] flow not found for session:", sessionId); return; }
  const node = flow.nodes.find(n => n.id === nodeId);
  if (!node || node.type !== "delay") { console.error("[delay] node not found or wrong type:", nodeId); return; }

  session.dripScheduledAt   = null;
  session.dripScheduleNames = (session.dripScheduleNames || []).filter(n => !n.endsWith(nodeId));
  session.markModified("dripScheduleNames");
  console.log(`[delay] fire — session=${sessionId} node=${nodeId} — advancing`);
  await advanceSession(session, flow, node, null);
};

module.exports = {
  handleIncomingMessage,
  executeNode,
  startFlowSession,
  timeoutStaleSessions,
  triggerNewContactFlows,
  executeDripNode,
  executeDelayNode,
  checkNewRegistrationFlows,
};
