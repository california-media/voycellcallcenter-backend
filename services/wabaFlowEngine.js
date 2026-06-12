/**
 * Waba Flow Engine
 * Executes flow nodes, routes incoming messages, handles timeouts.
 */

const axios = require("axios");
const mongoose = require("mongoose");
const User = require("../models/userModel");
const WabaFlow = require("../models/WabaFlow");
const WabaFlowSession = require("../models/WabaFlowSession");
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

  if (node.type === "delay") return; // handled by scheduler — just move forward

  if (node.type === "addToGroup") {
    const { tagId, tagName } = d;
    if (!tagId) return;
    const Model = await resolveContactModel(session.contactPhone, session.companyAdmin);
    if (Model) {
      await Model.model.findOneAndUpdate(
        { _id: Model.recordId },
        {
          $addToSet: { tags: { tag_id: tagId, tag: tagName || "", emoji: "🏷️", order: 0, globalOrder: 0 } },
          $push: { activities: { action: "Added to group", type: "whatsapp", title: `Added to group "${tagName || tagId}"`, description: `Via automation flow: ${flow?.name || "automation"}`, timestamp: new Date() } },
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
    if (!field) return;
    const rec = await resolveContactModel(session.contactPhone, session.companyAdmin);
    if (rec) {
      if (field === "notes") {
        await rec.model.findOneAndUpdate({ _id: rec.recordId }, [{ $set: { notes: { $concat: [
          { $ifNull: ["$notes", ""] },
          { $cond: [{ $gt: [{ $strLenCP: { $ifNull: ["$notes", ""] } }, 0] }, "\n", ""] },
          value
        ] } } }]);
      } else {
        await rec.model.findOneAndUpdate({ _id: rec.recordId }, { $set: { [field]: value } });
      }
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
    const senderName = `${adminUser?.firstname || ""} ${adminUser?.lastname || ""}`.trim();

    const rec = await resolveContactModel(session.contactPhone, session.companyAdmin);
    let contact = null;
    if (rec) {
      const RecordModel = rec.type === "contact" ? Contact : Lead;
      contact = await RecordModel.findById(rec.recordId).lean();
    }

    const replace = (str) => (str || "")
      .replace(/{{firstname}}/g, contact?.firstname || "")
      .replace(/{{lastname}}/g, contact?.lastname || "")
      .replace(/{{email}}/g, contact?.emailAddresses?.[0] || "")
      .replace(/{{phone}}/g, session.contactPhone || "")
      .replace(/{{designation}}/g, contact?.designation || "")
      .replace(/{{senderName}}/g, senderName);

    const finalSubject = replace(subject);
    const finalBody = replace(body);
    const recipient = toEmail || contact?.emailAddresses?.[0];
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

  if (node.type === "webhook") {
    const { url, method = "POST", headers = {}, body = {} } = d;
    if (url) {
      await axios({ method, url, headers, data: body }).catch(() => {});
    }
    return;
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
  if (["text", "media", "interactiveButtons", "interactiveList"].includes(node.type)) {
    const payload = buildPayload(node);
    let metaMessageId = null;
    if (payload && phoneNumberId && accessToken) {
      const metaResult = await sendWabaMessage(phoneNumberId, accessToken, session.contactPhone, payload).catch(() => null);
      metaMessageId = metaResult?.messages?.[0]?.id || null;
    }

    const d = node.data || {};
    const storedMessageType =
      node.type === "text"   ? "text" :
      node.type === "media"  ? (d.mediaType || "image") :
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
      node.type === "text"  ? { text: d.message || "" } :
      node.type === "media" ? { mediaUrl: d.url || "", caption: d.caption || "" } :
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

  // captureInput: pause and wait for user's next reply (field saved in handleIncomingMessage)
  if (node.type === "captureInput") {
    console.log(`[flowEngine] captureInput node — waiting for user reply, field="${node.data?.field}"`);
    session.lastActivityAt = new Date();
    await session.save();
    return;
  }

  // Action nodes
  if (["delay", "addToGroup", "removeFromGroup", "updateContact", "sendEmail", "webhook"].includes(node.type)) {
    await executeActionNode(node, session, flow);
    await advanceSession(session, flow, node, null);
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
    nextEdge = outEdges.find((e) => e.sourceHandle === userInput) || outEdges[0];
  } else {
    nextEdge = outEdges[0];
  }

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

const saveCapturedField = async (session, field, value, meta = {}) => {
  console.log(`[captureInput] saveCapturedField called — field="${field}" value="${value}" phone=${session.contactPhone}`);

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
   HANDLE INCOMING USER MESSAGE
   Called from webhook handler
───────────────────────────────────────────── */
const handleIncomingMessage = async (companyAdminId, fromPhone, messageType, messageContent, senderName = "") => {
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
    const flowCancelKeyword = flow.cancelKeyword?.trim().toLowerCase();
    const isCancelMessage = DEFAULT_CANCEL_KEYWORDS.includes(rawText) || (flowCancelKeyword && rawText === flowCancelKeyword);

    if (isCancelMessage) {
      console.log(`[flowEngine] cancel keyword received="${rawText}" — ending session for ${fromPhone}`);
      await endSession(session, flow, "cancelled");
      try {
        const companyAdmin = await User.findById(companyAdminId).select("whatsappWaba").lean();
        const { phoneNumberId, accessToken } = companyAdmin?.whatsappWaba || {};
        if (phoneNumberId && accessToken) {
          await sendWabaMessage(phoneNumberId, accessToken, fromPhone, {
            type: "text",
            text: { body: "You have exited the flow. Type your message anytime to start again." },
          });
        }
      } catch (e) {
        console.error("[flowEngine] failed to send cancel confirmation:", e.message);
      }
      return;
    }

    const currentNode = flow.nodes.find((n) => n.id === session.currentNodeId);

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
        question: currentNode.data?.body || currentNode.data?.message || "",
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
          const payload = buildPayload(currentNode);
          if (payload) {
            await sendWabaMessage(phoneNumberId, accessToken, fromPhone, payload);
          }
          await sendWabaMessage(phoneNumberId, accessToken, fromPhone, {
            type: "text",
            text: { body: "Please select one of the options above." },
          });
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
        saveResult = await saveCapturedField(session, captureField, userAnswer);
      } else {
        console.warn("[captureInput] no userAnswer extracted — message type:", messageType);
        saveResult = { ok: false, message: rejectionOverride || "Could not read your reply. Please try again." };
      }

      // Send rejection message back to user if save failed
      if (!saveResult.ok) {
        const errorMsg = rejectionOverride || saveResult.message || "Could not save your reply. Please try again.";
        console.log(`[captureInput] sending rejection message to ${session.contactPhone}: "${errorMsg}"`);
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
        // Don't advance — stay on this node so user can retry
        session.lastActivityAt = new Date();
        await session.save();
        return;
      }
    }

    // Advance to next node based on button id (for branching) or just next
    await advanceSession(session, flow, currentNode, buttonId || userAnswer);
    return;
  }

  // 2. No active session — check Basic Replies
  await handleBasicReply(companyAdminId, fromPhone, messageContent);

  // 3. Check if any active flow has a keyword trigger matching this message
  const msgText = messageContent?._msgText || messageContent?.text?.body || messageContent?.text || "";
  if (msgText) {
    await checkFlowKeywordTrigger(companyAdminId, fromPhone, msgText, senderName);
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

    const kw = keyword.trim().toLowerCase();
    const msg = msgText.trim().toLowerCase();
    const matches = matchCriteria === "exact" ? msg === kw : msg.includes(kw);
    if (!matches) continue;

    // Start session
    await startFlowSession(flow, companyAdminId, fromPhone, senderName);
    break;
  }
};

/* ─────────────────────────────────────────────
   START A FLOW SESSION
───────────────────────────────────────────── */
const startFlowSession = async (flow, companyAdminId, phone, senderName = "") => {
  // Kill existing active sessions
  await WabaFlowSession.updateMany(
    { companyAdmin: companyAdminId, contactPhone: phone, status: "active" },
    { status: "timeout" }
  );

  const triggerNode = flow.nodes.find((n) => n.type === "trigger");
  const firstEdge = flow.edges.find((e) => e.source === triggerNode?.id);
  const firstNodeId = firstEdge?.target;
  if (!firstNodeId) return;

  const session = await WabaFlowSession.create({
    flow: flow._id,
    companyAdmin: companyAdminId,
    contactPhone: phone,
    currentNodeId: firstNodeId,
    status: "active",
  });

  // Ensure a contact record exists so action nodes (addToGroup, updateContact, etc.) have a record to write to
  const existing = await resolveContactModel(phone, companyAdminId);
  const displayName = senderName || phone;
  if (!existing) {
    const digits = phone.replace(/\D/g, "");
    const newLeadId = new mongoose.Types.ObjectId();
    console.log("[flowEngine] creating new lead with contact_id:", newLeadId.toString());
    await Lead.create({
      _id: newLeadId,
      contact_id: newLeadId,
      phoneNumbers: [{ number: digits }],
      createdBy: companyAdminId,
      firstname: displayName,
      isWabaChat: true,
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
   END SESSION + SAVE SUBMISSION
───────────────────────────────────────────── */
const endSession = async (session, flow, status) => {
  session.status = status;
  session.completedAt = new Date();
  await session.save();

  // Resolve contact/lead
  const rec = await resolveContactModel(session.contactPhone, session.companyAdmin);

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
  });
};

/* ─────────────────────────────────────────────
   TIMEOUT CRON — call from a scheduled job
───────────────────────────────────────────── */
const timeoutStaleSessions = async () => {
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const staleSessions = await WabaFlowSession.find({
    status: "active",
    lastActivityAt: { $lt: cutoff },
  });

  for (const session of staleSessions) {
    const flow = await WabaFlow.findById(session.flow);
    if (flow) await endSession(session, flow, "timeout");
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

module.exports = {
  handleIncomingMessage,
  executeNode,
  startFlowSession,
  timeoutStaleSessions,
  triggerNewContactFlows,
};
