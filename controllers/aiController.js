// const OpenAI = require("openai");
const multer  = require("multer");
const { Readable } = require("stream");

const axios = require("axios");
const { GoogleGenerativeAI } = require("@google/generative-ai");
const CallAnalysis = require("../models/CallAnalysis");
const CallHistory = require("../models/CallHistory");
const User = require("../models/userModel");
const YeastarToken = require("../models/YeastarToken");
const { getDeviceToken } = require("../services/yeastarTokenService");

const ANALYSIS_PROMPT = `You are a professional call center quality analyst. Analyze the provided phone call audio recording.

Identify exactly two speakers:
- AGENT: the call center representative (speaks first with a professional greeting, formal/consistent tone)
- CUSTOMER: the caller (variable tone, has an issue or inquiry)

Return a JSON object with EXACTLY this structure (raw JSON only, no markdown wrapper):
{
  "transcript": "<full verbatim transcript of the entire call>",
  "language": "<primary language(s) detected, e.g. 'Arabic', 'English', 'Arabic/English'>",
  "conversation": [
    { "speaker": "Agent", "text": "<what they said>", "timestampSeconds": 0 },
    { "speaker": "Customer", "text": "<what they said>", "timestampSeconds": 5 }
  ],
  "summary": "<2-3 sentence summary of the call>",
  "sentiment": {
    "overall": "<positive|neutral|negative|mixed>",
    "agentTone": "<e.g. professional, friendly, rushed, abrupt>",
    "customerTone": "<e.g. polite, frustrated, angry, satisfied>",
    "customerEmotion": "<e.g. satisfied, frustrated, confused, angry, happy>"
  },
  "tags": ["<topic tags: e.g. billing, complaint, technical, resolved, refund, new-customer>"],
  "agentScore": {
    "overall": <integer 0-10>,
    "greetedProperly": <true if agent introduced themselves and greeted warmly>,
    "closedProperly": <true if agent thanked customer and closed professionally>,
    "interruptedCustomer": <true if agent interrupted customer mid-sentence at least once>,
    "talkTimeRatioPercent": <integer 0-100, percentage of total call time the agent spoke>,
    "scriptComplianceScore": <integer 0-10, adherence to professional call handling standards>,
    "notes": "<2-3 sentences of coaching feedback: what the agent did well and what to improve>"
  },
  "issueResolved": <true if the customer's issue was resolved on this call>,
  "escalationFlag": <true if customer demanded a supervisor or was extremely hostile>,
  "actionItems": ["<follow-up action 1>", "<follow-up action 2>"]
}`;

function getAudioMimeType(filename) {
  const ext = (filename || "").split(".").pop().toLowerCase();
  return { gsm: "audio/gsm", mp3: "audio/mpeg", ogg: "audio/ogg" }[ext] || "audio/wav";
}

const getGeminiModel = () =>
  new GoogleGenerativeAI(process.env.GEMINI_API_KEY).getGenerativeModel({ model: "gemini-2.5-flash-lite" });

// callDeviceId: the device the call was recorded on (CallHistory.deviceId; null on old records)
async function downloadRecordingBuffer(agentUserId, extensionNumber, recordFile, callDeviceId = null) {
  const user = await User.findById(agentUserId).select("PBXDetails assignedExtensions");
  if (!user) throw new Error("Agent user not found");

  // The call record's own device wins (the extension may have moved since);
  // otherwise match the call's extension to the right device
  const extEntry = (user.assignedExtensions || []).find(
    (e) => e.extensionNumber === String(extensionNumber) && e.assignedDeviceId
  );
  const assignedDeviceId = callDeviceId || extEntry?.assignedDeviceId || user.PBXDetails?.assignedDeviceId;
  if (!assignedDeviceId) throw new Error("No PBX device found for this call");

  const token = await getDeviceToken(assignedDeviceId, "pbx");

  // Get baseUrl from extension entry, fallback to YeastarToken collection
  // (with the record's device, always that device's own base URL from YeastarToken)
  let PBX_BASE_URL = callDeviceId ? null : (extEntry?.PBX_BASE_URL || user.PBXDetails?.PBX_BASE_URL || null);
  if (!PBX_BASE_URL) {
    const tokenDoc = await YeastarToken.findOne({ deviceId: assignedDeviceId }).select("base_url").lean();
    PBX_BASE_URL = tokenDoc?.base_url || null;
  }
  if (!PBX_BASE_URL) throw new Error("No PBX base URL found for this device");

  const step1 = await axios.get(
    `${PBX_BASE_URL}/recording/download?access_token=${token}&file=${encodeURIComponent(recordFile)}`
  );
  if (!step1.data?.download_resource_url) {
    throw new Error("Yeastar did not return download_resource_url");
  }

  const mediaBaseUrl = (() => {
    try { return `${new URL(PBX_BASE_URL).protocol}//${new URL(PBX_BASE_URL).host}`; }
    catch { return PBX_BASE_URL; }
  })();

  const audioResponse = await axios.get(
    `${mediaBaseUrl}${step1.data.download_resource_url}?access_token=${token}`,
    { responseType: "arraybuffer" }
  );
  return Buffer.from(audioResponse.data);
}

const MAX_INLINE_BYTES = 18 * 1024 * 1024; // 18 MB — Gemini inline limit is 20 MB decoded

async function analyzeCall(callHistoryId, companyId) {
  console.log(`[AI:analyzeCall] START callHistoryId=${callHistoryId}`);

  // Guard: skip if already running or completed — prevents duplicate Gemini calls on double-click
  const existing = await CallAnalysis.findOne({ callHistoryId });
  if (existing?.status === "processing") {
    console.log(`[AI:analyzeCall] SKIP — already processing callHistoryId=${callHistoryId}`);
    return existing;
  }
  if (existing?.status === "completed") {
    console.log(`[AI:analyzeCall] SKIP — already completed callHistoryId=${callHistoryId}`);
    return existing;
  }

  const analysis = await CallAnalysis.findOneAndUpdate(
    { callHistoryId },
    { $set: { status: "processing", error: null }, $setOnInsert: { callHistoryId, companyId } },
    { upsert: true, new: true }
  );

  try {
    const callHistory = await CallHistory.findById(callHistoryId);
    console.log(`[AI:analyzeCall] callHistory found=${!!callHistory} record_file="${callHistory?.record_file}" userId=${callHistory?.userId}`);
    if (!callHistory?.record_file) throw new Error("No recording file for this call");

    console.log(`[AI:analyzeCall] downloading recording extensionNumber=${callHistory.extensionNumber}`);
    const audioBuffer = await downloadRecordingBuffer(callHistory.userId, callHistory.extensionNumber, callHistory.record_file, callHistory.deviceId);
    console.log(`[AI:analyzeCall] audio downloaded size=${audioBuffer.length} bytes (${(audioBuffer.length/1024/1024).toFixed(2)} MB)`);
    if (audioBuffer.length > MAX_INLINE_BYTES) {
      throw new Error(`Recording too large for analysis (${Math.round(audioBuffer.length / 1024 / 1024)} MB, limit 18 MB)`);
    }
    const mimeType = getAudioMimeType(callHistory.record_file);
    console.log(`[AI:analyzeCall] mimeType=${mimeType}`);

    if (!process.env.GEMINI_API_KEY) {
      throw new Error("GEMINI_API_KEY is not configured on this server");
    }

    const model = getGeminiModel();
    console.log(`[AI:analyzeCall] sending to Gemini...`);

    const GEMINI_TIMEOUT_MS = 120_000; // 2 min — fail fast instead of hanging forever
    const result = await Promise.race([
      model.generateContent({
        contents: [{
          role: "user",
          parts: [
            { inlineData: { data: audioBuffer.toString("base64"), mimeType } },
            { text: ANALYSIS_PROMPT },
          ],
        }],
        generationConfig: { responseMimeType: "application/json" },
      }),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("Gemini API timeout after 2 minutes")), GEMINI_TIMEOUT_MS)
      ),
    ]);

    console.log(`[AI:analyzeCall] Gemini responded, parsing JSON...`);
    const parsed = JSON.parse(result.response.text());

    Object.assign(analysis, {
      status: "completed",
      transcript: parsed.transcript,
      language: parsed.language,
      conversation: parsed.conversation || [],
      summary: parsed.summary,
      sentiment: parsed.sentiment,
      tags: parsed.tags || [],
      agentScore: parsed.agentScore,
      issueResolved: parsed.issueResolved,
      escalationFlag: parsed.escalationFlag,
      actionItems: parsed.actionItems || [],
      analyzedAt: new Date(),
      error: undefined,
    });
    console.log(`[AI:analyzeCall] DONE status=completed summary="${parsed.summary?.slice(0,80)}..."`);
    await analysis.save();
    return analysis;
  } catch (err) {
    console.error(`[AI:analyzeCall] FAILED callHistoryId=${callHistoryId} error="${err.message}"`);
    analysis.status = "failed";
    analysis.error = err.message;
    await analysis.save();
    throw err;
  }
}

// POST /ai/analyze-call/:callHistoryId — triggers analysis (non-blocking)
exports.analyzeCallHandler = async (req, res) => {
  try {
    const { callHistoryId } = req.params;
    const companyId = req.user.companyId || req.user._id;

    const callHistory = await CallHistory.findById(callHistoryId).select("userId companyAdminId");
    if (!callHistory) return res.status(404).json({ status: "error", message: "Call not found" });

    const callCompany = callHistory.companyAdminId || callHistory.userId;
    if (String(callCompany) !== String(companyId) && req.user.role !== "superadmin") {
      return res.status(403).json({ status: "error", message: "Access denied" });
    }

    console.log(`[AI] analyzeCallHandler triggered callHistoryId=${callHistoryId} companyId=${companyId}`);
    analyzeCall(callHistoryId, companyId).catch((err) =>
      console.error("[AI] analyzeCall background error:", err.message)
    );

    res.json({ status: "success", message: "Analysis started" });
  } catch (err) {
    res.status(500).json({ status: "error", message: err.message });
  }
};

// GET /ai/analyze-call/:callHistoryId — poll for result
exports.getCallAnalysisHandler = async (req, res) => {
  try {
    const companyId = req.user.companyId || req.user._id;
    const query = req.user.role === "superadmin"
      ? { callHistoryId: req.params.callHistoryId }
      : { callHistoryId: req.params.callHistoryId, companyId };
    const analysis = await CallAnalysis.findOne(query);
    if (!analysis) return res.json({ status: "success", data: null });
    res.json({ status: "success", data: analysis });
  } catch (err) {
    res.status(500).json({ status: "error", message: err.message });
  }
};

exports.analyzeCall = analyzeCall;

// In-memory per-call transcription overrides keyed by `device:ext`, i.e.
// `${assignedDeviceId}:${extensionNumber}` (`:${extensionNumber}` when no device was sent).
// The same extension number can exist on several devices, each with one call at a time,
// so this is safe without a DB.
// Entries: { action: 'analyze'|'skip', expiresAt: number }
const transcriptionOverrides = new Map();

// POST /ai/call-transcription-override
// Body: { extensionNumber, assignedDeviceId?, action: 'analyze'|'skip' }
exports.setCallTranscriptionOverrideHandler = (req, res) => {
  const { extensionNumber, action, assignedDeviceId } = req.body;
  if (!extensionNumber || !["analyze", "skip"].includes(action)) {
    return res.status(400).json({ status: "error", message: "extensionNumber and action ('analyze'|'skip') required" });
  }
  // Keyed by device + extension so the same extension number on another device is unaffected
  transcriptionOverrides.set(`${assignedDeviceId || ""}:${extensionNumber}`, {
    action,
    expiresAt: Date.now() + 10 * 60 * 1000, // 10-minute TTL
  });
  res.json({ status: "success" });
};

// Called by CDR handler — checks and consumes a pending override for this `device:ext`,
// falling back to a no-device `:ext` override
exports.consumeTranscriptionOverride = (extensionNumber, deviceId) => {
  let key = `${deviceId || ""}:${extensionNumber}`;
  let entry = transcriptionOverrides.get(key);
  if (!entry) {
    key = `:${extensionNumber}`; // legacy/no-device override
    entry = transcriptionOverrides.get(key);
  }
  if (!entry) return null;
  transcriptionOverrides.delete(key);
  if (entry.expiresAt < Date.now()) return null;
  return entry.action;
};

// const getOpenAI = () => new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

// ── POST /ai/generate-content ─────────────────────────────────────────────────
exports.generateContent = async (req, res) => {
  return res.status(503).json({ status: "error", message: "AI content generation is currently disabled." });

  // try {
  //   const { prompt, type = "email" } = req.body;
  //   if (!prompt?.trim()) return res.status(400).json({ status: "error", message: "prompt is required" });

  //   const isEmail = type === "email";

  //   const systemPrompt = isEmail
  //     ? `You are an expert email copywriter for VOYCELL, a VoIP and call-center SaaS platform.
  // Generate exactly 3 distinct professional email variations based on the user's request.
  // Each variation must have:
  //   - "subject": a compelling email subject line (max 100 chars)
  //   - "title": the main heading inside the email body — can include inline HTML for styling (e.g. <span style="color:#6366f1">text</span>)
  //   - "body": a complete, well-structured HTML email body (use <p>, <b>, <ul>, <li>, <a>, inline styles — NO <html>/<head>/<body> tags)
  // Return ONLY a valid JSON array of 3 objects. No explanation, no markdown code block.`
  //     : `You are writing in-app push notifications for VOYCELL, a VoIP and call-center SaaS.
  // Generate exactly 3 distinct notification variations based on the user's request.
  // Each variation must have:
  //   - "title": short notification title (max 80 chars)
  //   - "description": one-line preview shown in the notification list (max 200 chars, plain text)
  //   - "body": full message shown when user opens the notification — can include simple HTML
  // Return ONLY a valid JSON array of 3 objects. No explanation, no markdown code block.`;

  //   const response = await getOpenAI().chat.completions.create({
  //     model: "gpt-4o-mini",
  //     messages: [
  //       { role: "system",  content: systemPrompt },
  //       { role: "user",    content: prompt.trim() },
  //     ],
  //     temperature: 0.8,
  //     response_format: { type: "json_object" },
  //   });

  //   const raw = response.choices[0].message.content;

  //   let parsed;
  //   try {
  //     const obj = JSON.parse(raw);
  //     parsed = Array.isArray(obj) ? obj : (obj.variations || obj.emails || obj.notifications || Object.values(obj)[0]);
  //   } catch (_) {
  //     return res.status(500).json({ status: "error", message: "AI returned unparseable JSON", raw });
  //   }

  //   if (!Array.isArray(parsed)) {
  //     return res.status(500).json({ status: "error", message: "AI response was not an array", raw });
  //   }

  //   res.json({ status: "success", suggestions: parsed.slice(0, 4) });
  // } catch (err) {
  //   console.error("[AI] generateContent error:", err.message);
  //   res.status(500).json({ status: "error", message: err.message });
  // }
};

// ── POST /ai/transcribe-and-summarize ─────────────────────────────────────────
exports.transcribeAndSummarize = async (req, res) => {
  return res.status(503).json({ status: "error", message: "AI transcription is currently disabled." });

  // try {
  //   const openai = getOpenAI();
  //   let audioFile;

  //   if (req.file) {
  //     const stream = Readable.from(req.file.buffer);
  //     stream.path = req.file.originalname || "call_audio.mp3";
  //     audioFile = stream;
  //   } else if (req.body?.audioUrl) {
  //     const fetch = (await import("node-fetch")).default;
  //     const resp  = await fetch(req.body.audioUrl);
  //     const buffer= Buffer.from(await resp.arrayBuffer());
  //     const stream = Readable.from(buffer);
  //     stream.path = "call_audio.mp3";
  //     audioFile = stream;
  //   } else {
  //     return res.status(400).json({ status: "error", message: "Provide an audio file or audioUrl" });
  //   }

  //   const transcription = await openai.audio.transcriptions.create({
  //     file:  audioFile,
  //     model: "whisper-1",
  //   });
  //   const transcriptText = transcription.text;

  //   const summaryResponse = await openai.chat.completions.create({
  //     model: "gpt-4o-mini",
  //     messages: [
  //       { role: "system", content: "You summarize call transcripts concisely." },
  //       { role: "user",   content: `Summarize this transcript in 3-4 sentences:\n\n${transcriptText}` },
  //     ],
  //     temperature: 0.3,
  //   });

  //   res.json({
  //     status:     "success",
  //     transcript: transcriptText,
  //     summary:    summaryResponse.choices[0].message.content,
  //   });
  // } catch (err) {
  //   console.error("[AI] transcribeAndSummarize error:", err.message);
  //   res.status(500).json({ status: "error", message: err.message });
  // }
};
