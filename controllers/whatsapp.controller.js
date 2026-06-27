const axios = require("axios");
const User = require("../models/userModel");
const mongoose = require("mongoose");
const { META_GRAPH_URL } = require("../config/whatsapp");
const WsConnection = require("../models/wsConnection");
const WhatsAppMessage = require("../models/whatsappMessage");
const WabaTemplate = require("../models/wabaTemplateModel");
const Contact = require("../models/contactModel");
const fs = require("fs");
const FormData = require("form-data");
const Lead = require("../models/leadModel");
const ConsentRequest = require("../models/consentRequestModel");
const WabaFlowSession = require("../models/WabaFlowSession");
const WabaFlow = require("../models/WabaFlow");
const MetaFlow = require("../models/MetaFlow");
const { downloadMetaMedia } = require("../services/metaMedia");
const { decryptFlowRequest, getPrivateKeyPem } = require("../services/wabaFlowEncryption");
const { uploadWhatsAppMediaToS3, uploadWhatsAppMediaProfileToS3 } = require("../utils/uploadWhatsAppMedia");
const { createCampaignSchedule, deleteCampaignSchedule } = require("../services/awsScheduler");
const { DeleteObjectCommand } = require("@aws-sdk/client-s3");
const s3 = require("../utils/s3"); // adjust path if needed
const dotenv = require("dotenv");
const { parsePhoneNumberFromString } = require("libphonenumber-js");
dotenv.config();

const {
    META_APP_ID,
    META_APP_SECRET,
    META_WHATSAPP_REDIRECT_URI,
    WHATSAPP_VERIFY_TOKEN,
    FRONTEND_URL,
} = process.env;

const updateChatLastMessage = async ({
    userId,
    chatNumber,
    direction,
    timestamp
}) => {

    // Field to update based on direction
    const timeField =
        direction === "incoming"
            ? "whatsappWaba.chats.$.lastIncomingTime"
            : "whatsappWaba.chats.$.lastOutgoingTime";

    // 1️⃣ Try updating existing chat
    const updateFields = { [timeField]: timestamp };
    const updateOps = { $set: updateFields };
    if (direction === "incoming") updateOps.$inc = { "whatsappWaba.chats.$.unreadCount": 1 };

    const updated = await User.findOneAndUpdate(
        {
            _id: userId,
            "whatsappWaba.chats.chatNumber": chatNumber
        },
        updateOps,
        { new: true }
    );

    // 2️⃣ If chat not exist → create new
    if (!updated) {
        await User.findByIdAndUpdate(userId, {
            $push: {
                "whatsappWaba.chats": {
                    chatNumber,
                    lastIncomingTime:
                        direction === "incoming" ? timestamp : null,
                    lastOutgoingTime:
                        direction === "outgoing" ? timestamp : null,
                    unreadCount: direction === "incoming" ? 1 : 0,
                }
            }
        });
    }
};


const parseMetaError = (error, step) => {
    const metaError = error.response?.data?.error;

    if (!metaError) {
        return {
            step,
            message: error.message || "Unknown Meta error"
        };
    }

    let message = metaError.message;

    /* Token errors */
    if (metaError.code === 190) {
        message = "Invalid or expired Access Token";
    }

    /* Permission errors */
    if (metaError.code === 10 || metaError.code === 200) {
        message = "Missing required WhatsApp permissions";
    }

    /* Invalid ID errors */
    if (metaError.code === 100) {
        message = `Invalid ${step} ID`;
    }

    return {
        step,
        message,
        meta: metaError
    };
};

// exports.connectWhatsApp = async (req, res) => {
//     try {
//         const {
//             accessToken,
//             businessAccountId,
//             wabaId,
//             phoneNumberId
//         } = req.body;

//         /* ================================
//            1️⃣ VERIFY BUSINESS
//         =================================*/
//         let businessRes;
//         try {
//             businessRes = await axios.get(
//                 `${META_GRAPH_URL}/${businessAccountId}`,
//                 { headers: { Authorization: `Bearer ${accessToken}` } }
//             );
//         } catch (error) {
//             const parsed = parseMetaError(error, "Business Account");
//             return res.status(400).json({
//                 status: "error",
//                 // step: parsed.step,
//                 message: parsed.message,
//                 // error: parsed.meta
//             });
//         }

//         /* ================================
//            2️⃣ VERIFY WABA UNDER BUSINESS
//         =================================*/
//         let wabaList;
//         try {
//             wabaList = await axios.get(
//                 `${META_GRAPH_URL}/${businessAccountId}/owned_whatsapp_business_accounts`,
//                 { headers: { Authorization: `Bearer ${accessToken}` } }
//             );
//         } catch (error) {
//             const parsed = parseMetaError(error, "WABA fetch");
//             return res.status(400).json({
//                 status: "error",
//                 // step: parsed.step,
//                 message: parsed.message,
//                 // error: parsed.meta
//             });
//         }

//         const wabaExists = wabaList.data.data.find(
//             w => w.id === wabaId
//         );

//         if (!wabaExists) {
//             return res.status(400).json({
//                 status: "error",
//                 // step: "WABA Validation",
//                 message: "WABA does not belong to this Business Account"
//             });
//         }

//         /* ================================
//            3️⃣ VERIFY PHONE UNDER WABA
//         =================================*/
//         let phoneList;
//         try {
//             phoneList = await axios.get(
//                 `${META_GRAPH_URL}/${wabaId}/phone_numbers`,
//                 { headers: { Authorization: `Bearer ${accessToken}` } }
//             );
//         } catch (error) {
//             const parsed = parseMetaError(error, "Phone Numbers fetch");
//             return res.status(400).json({
//                 status: "error",
//                 // step: parsed.step,
//                 message: parsed.message,
//                 // error: parsed.meta
//             });
//         }

//         const phoneExists = phoneList.data.data.find(
//             p => p.id === phoneNumberId
//         );

//         if (!phoneExists) {
//             return res.status(400).json({
//                 status: "error",
//                 // step: "Phone Validation",
//                 message: "Phone Number does not belong to this WABA"
//             });
//         }

//         /* ================================
//            4️⃣ SAVE CONNECTION
//         =================================*/
//         await User.findByIdAndUpdate(req.user._id, {
//             whatsappWaba: {
//                 isConnected: true,
//                 businessAccountId,
//                 wabaId,
//                 phoneNumberId,
//                 phoneNumber: phoneExists.display_phone_number,
//                 accessToken
//             }
//         });

//         return res.json({
//             status: "success",
//             message: "WABA Connected Successfully"
//         });

//     } catch (err) {
//         return res.status(500).json({
//             status: "error",
//             step: "Server",
//             message: "Internal server error",
//             error: err.message
//         });
//     }
// };

exports.connectWhatsApp = async (req, res) => {
    try {
        const {
            accessToken,
            appId,
            wabaId,
            phoneNumberId
        } = req.body;

        if (!accessToken || !appId || !wabaId || !phoneNumberId) {
            return res.status(400).json({
                status: "error",
                message: "accessToken, appId, wabaId, and phoneNumberId are all required.",
            });
        }

        const businessAccountId = appId;

        /* ================================
           1️⃣ VERIFY BUSINESS
        =================================*/
        let businessRes;
        try {
            businessRes = await axios.get(
                `${META_GRAPH_URL}/${businessAccountId}`,
                { headers: { Authorization: `Bearer ${accessToken}` } }
            );
            console.log("Business fetch response:", businessRes.data);
        } catch (error) {
            const parsed = parseMetaError(error, "Business Account");
            return res.status(400).json({
                status: "error",
                // step: parsed.step,
                message: parsed.message,
                // error: parsed.meta
            });
        }

        /* ================================
           2️⃣ VERIFY WABA UNDER BUSINESS
        =================================*/
        let wabaList;
        try {
            wabaList = await axios.get(
                `${META_GRAPH_URL}/${wabaId}`,
                { headers: { Authorization: `Bearer ${accessToken}` } }
            );
            console.log("WABA list response:", wabaList.data);
        } catch (error) {
            const parsed = parseMetaError(error, "WABA fetch");
            return res.status(400).json({
                status: "error",
                // step: parsed.step,
                message: parsed.message,
                // error: parsed.meta
            });
        }

        const wabaExists = wabaList.data.id === wabaId;

        if (!wabaExists) {
            return res.status(400).json({
                status: "error",
                // step: "WABA Validation",
                message: "WABA does not belong to this Business Account"
            });
        }

        /* ================================
           3️⃣ VERIFY PHONE UNDER WABA
        =================================*/
        let phoneList;
        try {
            phoneList = await axios.get(
                `${META_GRAPH_URL}/${wabaId}/phone_numbers`,
                { headers: { Authorization: `Bearer ${accessToken}` } }
            );
        } catch (error) {
            const parsed = parseMetaError(error, "Phone Numbers fetch");
            return res.status(400).json({
                status: "error",
                // step: parsed.step,
                message: parsed.message,
                // error: parsed.meta
            });
        }

        const phoneExists = phoneList.data.data.find(
            p => p.id === phoneNumberId
        );

        if (!phoneExists) {
            return res.status(400).json({
                status: "error",
                // step: "Phone Validation",
                message: "Phone Number does not belong to this WABA"
            });
        }

        // Check if another account already has this WABA connected
        const existingWabaUser = await User.findOne({
            "whatsappWaba.phoneNumberId": phoneNumberId,
            _id: { $ne: req.user._id }
        }).select("email whatsappWaba.isConnected").lean();

        if (existingWabaUser && existingWabaUser.whatsappWaba?.isConnected) {
            // If caller didn't confirm force-disconnect, ask for confirmation
            if (!req.body.forceDisconnect) {
                return res.status(409).json({
                    status: "already_connected",
                    connectedEmail: existingWabaUser.email,
                    message: `This WABA is currently connected to ${existingWabaUser.email}. Proceeding will disconnect it from that account.`
                });
            }
            // force=true: disconnect the other account
            await User.updateMany(
                { "whatsappWaba.phoneNumberId": phoneNumberId, _id: { $ne: req.user._id } },
                {
                    $set: {
                        "whatsappWaba.isConnected": false,
                        "whatsappWaba.businessAccountId": null,
                        "whatsappWaba.wabaId": null,
                        "whatsappWaba.phoneNumberId": null,
                        "whatsappWaba.phoneNumber": null,
                        "whatsappWaba.accessToken": null,
                    }
                }
            );
        }

        /* ================================
           4️⃣ SAVE CONNECTION
        =================================*/
        // Read old wabaId before overwriting — needed for stale template cleanup
        const existingUser = await User.findById(req.user._id).select("whatsappWaba.wabaId").lean();
        const oldWabaId = existingUser?.whatsappWaba?.wabaId;

        await User.findByIdAndUpdate(req.user._id, {
            whatsappWaba: {
                isConnected: true,
                businessAccountId,
                wabaId,
                phoneNumberId,
                phoneNumber: phoneExists.display_phone_number,
                accessToken
            }
        });

        // Delete stale templates from previous WABA account
        if (oldWabaId && oldWabaId !== wabaId) {
            try {
                const deleted = await WabaTemplate.deleteMany({ user: req.user._id, wabaId: oldWabaId });
                console.log(`[connectWhatsApp] cleaned up ${deleted.deletedCount} stale templates from old wabaId=${oldWabaId}`);
            } catch (cleanupErr) {
                console.warn("[connectWhatsApp] stale template cleanup failed (non-fatal):", cleanupErr.message);
            }
        }

        /* ================================
           5️⃣ SUBSCRIBE WABA TO APP WEBHOOK
           Must use app access token (APP_ID|APP_SECRET), not the user token.
           Without this Meta does not send incoming messages to our webhook URL.
        =================================*/
        try {
            const appAccessToken = `${META_APP_ID}|${META_APP_SECRET}`;
            const subscribeRes = await axios.post(
                `${META_GRAPH_URL}/${wabaId}/subscribed_apps`,
                {},
                { headers: { Authorization: `Bearer ${appAccessToken}` } }
            );
            console.log("WABA webhook subscription result:", subscribeRes.data);
        } catch (subErr) {
            console.warn("WABA webhook subscription failed (non-fatal):", subErr?.response?.data || subErr.message);
        }

        return res.json({
            status: "success",
            message: "WABA Connected Successfully"
        });

    } catch (err) {
        return res.status(500).json({
            status: "error",
            step: "Server",
            message: "Internal server error",
            error: err.message
        });
    }
};

exports.resubscribeWabaWebhook = async (req, res) => {
    try {
        const user = await User.findById(req.user._id).lean();
        const { wabaId, accessToken } = user?.whatsappWaba || {};

        if (!wabaId) {
            return res.status(400).json({ success: false, message: "No WABA connected for this account" });
        }

        // Prefer permanent system user token — never expires.
        // Fall back to stored user longLivedToken if system token not configured.
        const systemUserToken = process.env.META_SYSTEM_USER_TOKEN;
        const tokenToUse = systemUserToken || accessToken;

        if (!tokenToUse) {
            return res.status(400).json({ success: false, message: "No access token available — please reconnect WhatsApp" });
        }

        const subscribeRes = await axios.post(
            `${META_GRAPH_URL}/${wabaId}/subscribed_apps`,
            {},
            { headers: { Authorization: `Bearer ${tokenToUse}` } }
        );

        console.log("WABA resubscribe result:", subscribeRes.data);
        return res.json({ success: true, message: "WABA webhook resubscribed successfully", data: subscribeRes.data });
    } catch (err) {
        console.error("WABA resubscribe error:", err?.response?.data || err.message);
        return res.status(500).json({ success: false, message: err?.response?.data?.error?.message || err.message });
    }
};

exports.disconnectWhatsApp = async (req, res) => {
    try {
        await User.findByIdAndUpdate(req.user._id, {
            $set: {
                "whatsappWaba.isConnected": false,
                "whatsappWaba.businessAccountId": null,
                "whatsappWaba.wabaId": null,
                "whatsappWaba.phoneNumberId": null,
                "whatsappWaba.phoneNumber": null,
                "whatsappWaba.accessToken": null,
            },
        });
        res.json({
            success: true,
            message: "WABA Disconnected Successfully",
        });
    } catch (err) {
        res.status(400).json({
            success: false,
            error: err.response?.data || err.message,
        });
    }
};

// controllers/whatsapp/getWabaProfile.js
exports.getWabaProfile = async (req, res) => {
    try {
        const userId = req.user._id;
        const user = await User.findById(userId);

        if (!user?.whatsappWaba?.phoneNumberId) {
            return res.status(400).json({
                success: false,
                message: "WABA not connected",
            });
        }

        const { phoneNumberId, accessToken } = user.whatsappWaba;
        console.log("[getWabaProfile] START — phoneNumberId:", phoneNumberId, "| wabaId (saved):", user.whatsappWaba.wabaId || "NONE", "| token tail:", accessToken ? `...${accessToken.slice(-12)}` : "MISSING");

        /* -------------------------------------------------- */
        /* 0️⃣ GET WABA ID (if not saved) */
        /* -------------------------------------------------- */

        let wabaId = user.whatsappWaba.wabaId;

        if (!wabaId) {
            console.log("[getWabaProfile] wabaId not in DB — fetching from Meta");
            try {
                const wabaRes = await axios.get(
                    `${META_GRAPH_URL}/${phoneNumberId}?fields=whatsapp_business_account`,
                    { headers: { Authorization: `Bearer ${accessToken}` } }
                );
                console.log("[getWabaProfile] waba fetch raw:", JSON.stringify(wabaRes.data));
                wabaId = wabaRes.data?.whatsapp_business_account?.id || null;
                user.whatsappWaba.wabaId = wabaId;
                console.log("[getWabaProfile] resolved wabaId:", wabaId);
            } catch (e) {
                console.error("[getWabaProfile] wabaId fetch failed:", e.response?.data?.error || e.message);
            }
        }

        /* -------------------------------------------------- */
        /* 1️⃣ BUSINESS PROFILE */
        /* -------------------------------------------------- */

        const profileUrl =
            `${META_GRAPH_URL}/${phoneNumberId}` +
            `/whatsapp_business_profile` +
            `?fields=about,address,description,email,profile_picture_url,websites,vertical`;

        let profile = {};
        try {
            const { data: profileRes } = await axios.get(profileUrl, { headers: { Authorization: `Bearer ${accessToken}` } });
            console.log("[getWabaProfile] business profile raw:", JSON.stringify(profileRes));
            profile = profileRes.data?.[0] || {};
        } catch (e) {
            console.warn("[getWabaProfile] business profile fetch failed:", e.response?.data?.error || e.message);
        }

        /* -------------------------------------------------- */
        /* 2️⃣ DISPLAY NAME */
        /* -------------------------------------------------- */

        const displayNameUrl =
            `${META_GRAPH_URL}/${phoneNumberId}` +
            `?fields=verified_name,name_status`;

        let displayNameRes = {};
        try {
            const { data } = await axios.get(displayNameUrl, { headers: { Authorization: `Bearer ${accessToken}` } });
            console.log("[getWabaProfile] display name raw:", JSON.stringify(data));
            displayNameRes = data;
        } catch (e) {
            console.warn("[getWabaProfile] display name fetch failed:", e.response?.data?.error || e.message);
        }

        /* -------------------------------------------------- */
        /* 3️⃣ QUALITY + LIMIT */
        /* -------------------------------------------------- */

        const qualityUrl =
            `${META_GRAPH_URL}/${phoneNumberId}` +
            `?fields=messaging_limit_tier,quality_score`;

        let qualityRes = {};
        try {
            const { data } = await axios.get(qualityUrl, { headers: { Authorization: `Bearer ${accessToken}` } });
            console.log("[getWabaProfile] quality raw:", JSON.stringify(data));
            qualityRes = data;
        } catch (e) {
            console.warn("[getWabaProfile] quality fetch failed:", e.response?.data?.error || e.message);
        }

        /* -------------------------------------------------- */
        /* 4️⃣ ACCOUNT STATUS (WABA LEVEL) */
        /* -------------------------------------------------- */

        let accountStatus = {};

        if (wabaId) {
            const accountUrl =
                `${META_GRAPH_URL}/${wabaId}` +
                `?fields=account_review_status,business_verification_status,status`;
            try {
                const { data: accountRes } = await axios.get(accountUrl, { headers: { Authorization: `Bearer ${accessToken}` } });
                console.log("[getWabaProfile] account status raw:", JSON.stringify(accountRes));
                accountStatus = accountRes;
            } catch (e) {
                console.warn("[getWabaProfile] account status fetch failed:", e.response?.data?.error || e.message);
            }
        } else {
            console.warn("[getWabaProfile] wabaId still null — skipping account status fetch");
        }

        /* -------------------------------------------------- */
        /* SAVE IN DB */
        /* -------------------------------------------------- */

        // quality_score from Meta is an object { score: "GREEN"|"YELLOW"|"RED", date: ... }
        // Normalise to always store as object so frontend can do qualityRating.score
        const rawQuality = qualityRes.quality_score;
        const normalisedQuality = rawQuality && typeof rawQuality === "object"
            ? rawQuality
            : { score: typeof rawQuality === "string" ? rawQuality : "N/A" };

        console.log("[getWabaProfile] SAVING — displayName:", displayNameRes.verified_name, "| name_status:", displayNameRes.name_status, "| quality:", JSON.stringify(normalisedQuality), "| messagingLimit:", qualityRes.messaging_limit_tier, "| accountReviewStatus:", accountStatus.account_review_status, "| status:", accountStatus.status);

        user.whatsappWaba.profile = {
            displayName: displayNameRes.verified_name || "",
            about: profile.about || "",
            address: profile.address || "",
            description: profile.description || "",
            email: profile.email || "",
            vertical: profile.vertical || "",
            websites: profile.websites || [],
            profilePictureUrl: profile.profile_picture_url || "",
        };

        user.whatsappWaba.displayName =
            displayNameRes.verified_name || "";

        user.whatsappWaba.qualityRating = normalisedQuality;

        user.whatsappWaba.messagingLimit =
            qualityRes.messaging_limit_tier || "TIER_1";

        user.whatsappWaba.accountReviewStatus =
            accountStatus.account_review_status || "UNKNOWN";

        user.whatsappWaba.businessVerificationStatus =
            accountStatus.business_verification_status || "UNKNOWN";

        user.whatsappWaba.status = accountStatus.status || "UNKNOWN";

        await user.save();

        console.log("[getWabaProfile] DONE — saved successfully");

        /* -------------------------------------------------- */

        return res.json({
            success: true,
            message: "WABA profile fetched",
            data: user.whatsappWaba,
        });

    } catch (error) {
        console.error("[getWabaProfile] FATAL error:", error.response?.data?.error || error.message, error.stack);
        // Return saved DB data so UI stays connected even when Meta API is unreachable
        try {
            const user = await User.findById(req.user._id).lean();
            if (user?.whatsappWaba?.isConnected) {
                return res.json({ success: true, message: "WABA profile (from DB)", data: user.whatsappWaba });
            }
        } catch (_) {}
        res.status(500).json({ success: false, message: "Failed to fetch WABA profile" });
    }
};

const uploadProfilePictureHandleToMeta = async ({
    accessToken,
    fileBuffer,
    fileName,
    mimeType,
    appId,
}) => {
    try {
        /* ───────── START SESSION ───────── */

        const startRes = await axios.post(
            `${META_GRAPH_URL}/${appId}/uploads`,
            null,
            {
                params: {
                    file_name: fileName,
                    file_length: fileBuffer.length,
                    file_type: mimeType,
                    access_token: accessToken,
                },
            }
        );

        if (!startRes.data?.id) {
            throw new Error("Upload session start failed");
        }

        const sessionId = startRes.data.id.replace(
            "upload:",
            ""
        );

        /* ───────── UPLOAD BYTES ───────── */

        const uploadRes = await axios.post(
            `${META_GRAPH_URL}/upload:${sessionId}`,
            fileBuffer,
            {
                headers: {
                    Authorization: `OAuth ${accessToken}`,
                    file_offset: "0",
                    "Content-Type": "application/octet-stream",
                },
                maxBodyLength: Infinity,
                maxContentLength: Infinity,
            }
        );

        if (!uploadRes.data?.h) {
            throw new Error("Handle not returned");
        }

        return uploadRes.data.h; // 🔥 4::aW...
    } catch (err) {
        throw err;
    }
};

exports.updateWabaProfile = async (req, res) => {
    // const {META_APP_ID} = getConfig()
    // const META_APP_ID = process.env.META_APP_ID;
    try {
        const userId = req.user._id;

        const {
            displayName,
            about,
            address,
            description,
            email,
            vertical,
            websites,
            webhookUrl,
            verifyToken,
        } = req.body;

        const user = await User.findById(userId);
        if (!user) {
            return res.status(404).json({
                success: false,
                message: "User not found",
            });
        }

        const { phoneNumberId, accessToken, wabaId } =
            user.whatsappWaba;

        if (!wabaId) {
            return res.status(400).json({
                success: false,
                message: "WABA ID missing",
            });
        }

        /* ─────────────────────────────
           1️⃣ UPDATE TEXT PROFILE
        ───────────────────────────── */

        try {
            await axios.post(
                `${META_GRAPH_URL}/${phoneNumberId}/whatsapp_business_profile`,
                {
                    messaging_product: "whatsapp",
                    about,
                    address,
                    description,
                    email,
                    vertical,
                    websites,
                },
                {
                    headers: {
                        Authorization: `Bearer ${accessToken}`,
                        "Content-Type": "application/json",
                    },
                }
            );
            console.log("[updateWabaProfile] ✅ text profile updated on Meta");
        } catch (e) {
            console.warn("[updateWabaProfile] ⚠️ text profile Meta update failed (saving locally anyway):", e.response?.data?.error || e.message);
        }

        /* ─────────────────────────────
   4️⃣ DISPLAY NAME UPDATE REQUEST
───────────────────────────── */

        if (displayName) {
            try {
                await axios.post(
                    `${META_GRAPH_URL}/${phoneNumberId}`,
                    { new_display_name: displayName },
                    {
                        headers: {
                            Authorization: `Bearer ${accessToken}`,
                            "Content-Type": "application/json",
                        },
                    }
                );
                user.whatsappWaba.displayNameRequested = displayName;
                console.log("[updateWabaProfile] ✅ display name change requested on Meta");
            } catch (e) {
                console.warn("[updateWabaProfile] ⚠️ display name Meta update failed (saving locally anyway):", e.response?.data?.error || e.message);
            }
        }

        /* ─────────────────────────────
           2️⃣ PROFILE PICTURE HANDLE FLOW
        ───────────────────────────── */

        if (req.file) {
            /* Get buffer from multer */

            let fileBuffer;
            if (req.file.buffer) {
                fileBuffer = req.file.buffer;
            } else {
                fileBuffer = fs.readFileSync(
                    req.file.path
                );
            }

            /* Upload → Get HANDLE */

            const handle =
                await uploadProfilePictureHandleToMeta({
                    accessToken,
                    fileBuffer,
                    fileName: req.file.originalname,
                    mimeType: req.file.mimetype,
                    // appId: process.env.META_APP_ID,
                    appId: META_APP_ID,
                });

            /* Set DP in Meta */

            await axios.post(
                `${META_GRAPH_URL}/${phoneNumberId}/whatsapp_business_profile`,
                {
                    messaging_product: "whatsapp",
                    profile_picture_handle: handle,
                },
                {
                    headers: {
                        Authorization: `Bearer ${accessToken}`,
                        "Content-Type": "application/json",
                    },
                }
            );

            /* Upload same image to S3 */

            const s3Url =
                await uploadWhatsAppMediaProfileToS3({
                    userId,
                    buffer: fileBuffer,
                    mimeType: req.file.mimetype,
                    originalName: "profile",
                });

            /* Save in DB */

            user.whatsappWaba.profilePictureUrl =
                handle;

            user.whatsappWaba.profilePictureS3Url =
                s3Url;
        }

        /* ─────────────────────────────
           3️⃣ SAVE OTHER DATA
        ───────────────────────────── */

        user.whatsappWaba.profile = {
            ...user.whatsappWaba.profile,
            about,
            address,
            description,
            email,
            vertical,
            websites,
        };

        if (webhookUrl)
            user.whatsappWaba.webhook.callbackUrl =
                webhookUrl;

        if (verifyToken)
            user.whatsappWaba.webhook.verifyToken =
                verifyToken;

        await user.save();

        res.json({
            success: true,
            message:
                "WABA profile + picture updated successfully",
            data: user.whatsappWaba,
        });
    } catch (error) {
        console.error("[updateWabaProfile] FATAL:", error.response?.data?.error || error.message, error.stack);
        res.status(500).json({
            success: false,
            message: error.response?.data?.error?.message || "Failed to update profile",
        });
    }
};

// controllers/whatsapp/refreshToken.js
// exports.refreshWabaToken = async (req, res) => {
//     try {
//         const userId = req.user._id;
//         const access_token_waba = req.body.access_token_waba;

//         const user = await User.findById(userId);

//         const wabaId = user.whatsappWaba.wabaId;
//         const businessAccountId = user.whatsappWaba.businessAccountId;

//         /* -------- SAVE NEW TOKEN -------- */

//         let wabaList;
//         try {
//             wabaList = await axios.get(
//                 `${META_GRAPH_URL}/${businessAccountId}/owned_whatsapp_business_accounts`,
//                 { headers: { Authorization: `Bearer ${access_token_waba}` } }
//             );
//         } catch (error) {
//             const parsed = parseMetaError(error, "WABA fetch");
//             return res.status(400).json({
//                 status: "error",
//                 // step: parsed.step,
//                 message: parsed.message,
//                 // error: parsed.meta
//             });
//         }

//         const wabaExists = wabaList.data.data.find(
//             w => w.id === wabaId
//         );

//         if (!wabaExists) {
//             return res.status(400).json({
//                 status: "error",
//                 // step: "WABA Validation",
//                 message: "WABA does not belong to this Business Account"
//             });
//         }

//         user.whatsappWaba.accessToken = access_token_waba;

//         // expires in seconds
//         // user.whatsappWaba.tokenExpiresAt = new Date(
//         //     Date.now() + 60 * 60 * 1000 // 1 hour in milliseconds
//         // );

//         await user.save();

//         res.json({
//             success: true,
//             message: "Access token refreshed",
//             accessToken: access_token_waba,
//             // expiresIn: 60 * 60,
//         });

//     } catch (error) {
//         res.status(500).json({
//             success: false,
//             message: "Failed to refresh token",
//         });
//     }
// };
exports.refreshWabaToken = async (req, res) => {
    try {
        const userId = req.user._id;
        const access_token_waba = req.body.access_token_waba;

        const user = await User.findById(userId);

        const wabaId = user.whatsappWaba.wabaId;
        const businessAccountId = user.whatsappWaba.businessAccountId;

        /* -------- SAVE NEW TOKEN -------- */

        /* ================================
           1️⃣ VERIFY BUSINESS
        =================================*/
        let businessRes;
        try {
            businessRes = await axios.get(
                `${META_GRAPH_URL}/${wabaId}`,
                { headers: { Authorization: `Bearer ${access_token_waba}` } }
            );
            console.log("Business fetch response:", businessRes.data);
            if (!businessRes.data || businessRes.data.id !== wabaId) {
                return res.status(400).json({
                    status: "error",
                    message: "Business Account does not match"
                });
            }

        } catch (error) {
            const parsed = parseMetaError(error, "Business Account");
            return res.status(400).json({
                status: "error",
                // step: parsed.step,
                message: parsed.message,
                // error: parsed.meta
            });
        }

        user.whatsappWaba.accessToken = access_token_waba;

        // expires in seconds
        // user.whatsappWaba.tokenExpiresAt = new Date(
        //     Date.now() + 60 * 60 * 1000 // 1 hour in milliseconds
        // );

        await user.save();

        res.json({
            success: true,
            message: "Access token refreshed",
            accessToken: access_token_waba,
            // expiresIn: 60 * 60,
        });

    } catch (error) {
        res.status(500).json({
            success: false,
            message: "Failed to refresh token",
        });
    }
};

/**
 * STEP 3: Webhook verification
 */
exports.webhookVerify = (req, res) => {
    const mode = req.query["hub.mode"];
    const token = req.query["hub.verify_token"];
    const challenge = req.query["hub.challenge"];

    if (mode === "subscribe" && token === WHATSAPP_VERIFY_TOKEN) {
        return res.status(200).send(challenge);
    }
    return res.sendStatus(403);
};


let isConnected = false;
async function connectDB() {
    if (isConnected) return;
    await mongoose.connect(process.env.MONGO_URL);
    isConnected = true;
}

/** STEP 4: Webhook to receive messages
 */
const { LambdaClient, InvokeCommand } = require("@aws-sdk/client-lambda");
// const { getConfig } = require("../utils/getConfig");

// Initialize AWS Lambda client 
const lambdaClient = new LambdaClient({
    region: "eu-north-1"
});

/** Helper: Normalize WhatsApp number
 */
function normalizeWhatsAppNumber(waId) {
    // Example: 917046658651 → countryCode: 91, number: 7046658651
    return {
        countryCode: waId.slice(0, 2),
        number: waId.slice(2)
    };
}

/** Helper: Find name from CRM (Contact/Lead) based on WhatsApp ID
 */
// async function findNameFromCRM({ userId, role, waId }) {
//     const { countryCode, number } = normalizeWhatsAppNumber(waId);

//     // 🔹 Query helper
//     const phoneQuery = {
//         phoneNumbers: {
//             $elemMatch: {
//                 countryCode,
//                 number
//             }
//         }
//     };

//     // ==============================
//     // 👤 AGENT FLOW
//     // ==============================
//     if (role === "user") {
//         const contact =
//             await Contact.findOne({ ...phoneQuery, createdBy: userId }) ||
//             await Lead.findOne({ ...phoneQuery, createdBy: userId });

//         if (contact) {
//             return `${contact.firstname || ""} ${contact.lastname || ""}`.trim();
//         }

//         return null;
//     }

//     // ==============================
//     // 👑 COMPANY ADMIN FLOW
//     // ==============================
//     if (role === "companyAdmin") {
//         // 1️⃣ Check admin’s own contacts/leads
//         let record =
//             await Contact.findOne({ ...phoneQuery, createdBy: userId }) ||
//             await Lead.findOne({ ...phoneQuery, createdBy: userId });

//         if (record) {
//             return `${record.firstname || ""} ${record.lastname || ""}`.trim();
//         }

//         // 2️⃣ Check agents under this admin
//         const agentIds = await User.find(
//             { createdByWhichCompanyAdmin: userId },
//             { _id: 1 }
//         ).lean();

//         const agentIdList = agentIds.map(a => a._id);

//         record =
//             await Contact.findOne({
//                 ...phoneQuery,
//                 createdBy: { $in: agentIdList }
//             }) ||
//             await Lead.findOne({
//                 ...phoneQuery,
//                 createdBy: { $in: agentIdList }
//             });
//         if (record) {
//             return `${record.firstname || ""} ${record.lastname || ""}`.trim();
//         }
//     }

//     return null;
// }

async function findNameFromCRM({ userId, role, waId }) {
    const { countryCode, number } = normalizeWhatsAppNumber(waId);

    // 🔹 Query helper
    const phoneQuery = {
        phoneNumbers: {
            $elemMatch: {
                countryCode,
                number
            }
        }
    };

    // ==============================
    // 👤 AGENT FLOW
    // ==============================
    if (role === "user") {
        const contact =
            await Contact.findOne({ ...phoneQuery, createdBy: userId }) ||
            await Lead.findOne({ ...phoneQuery, createdBy: userId });

        if (contact) {
            return `${contact.firstname || ""} ${contact.lastname || ""}`.trim();
        }

        return null;
    }

    // ==============================
    // 👑 COMPANY ADMIN FLOW
    // ==============================
    if (role === "companyAdmin") {
        // 1️⃣ Check admin’s own contacts/leads
        let record =
            await Contact.findOne({ ...phoneQuery, createdBy: userId }) ||
            await Lead.findOne({ ...phoneQuery, createdBy: userId });

        if (record) {
            return `${record.firstname || ""} ${record.lastname || ""}`.trim();
        }

        // 2️⃣ Check agents under this admin
        const agentIds = await User.find(
            { createdByWhichCompanyAdmin: userId },
            { _id: 1 }
        ).lean();

        const agentIdList = agentIds.map(a => a._id);

        record =
            await Contact.findOne({
                ...phoneQuery,
                createdBy: { $in: agentIdList }
            }) ||
            await Lead.findOne({
                ...phoneQuery,
                createdBy: { $in: agentIdList }
            });
        if (record) {
            return `${record.firstname || ""} ${record.lastname || ""}`.trim();
        }
    }

    if (role === "superadmin") {
        // 1️⃣ Superadmin's own contacts/leads
        let record =
            await Contact.findOne({ ...phoneQuery, createdBy: userId }) ||
            await Lead.findOne({ ...phoneQuery, createdBy: userId });

        if (record) {
            return `${record.firstname || ""} ${record.lastname || ""}`.trim();
        }

        // 2️⃣ Search across ALL company admins and their agents — superadmin-only
        const allCompanyAdmins = await User.find({ role: "companyAdmin" }, { _id: 1 }).lean();
        const allAgents        = await User.find({ role: "user" },         { _id: 1 }).lean();
        const allOwnerIds = [
            ...allCompanyAdmins.map(u => u._id),
            ...allAgents.map(u => u._id),
        ];

        record =
            await Contact.findOne({ ...phoneQuery, createdBy: { $in: allOwnerIds } }) ||
            await Lead.findOne({ ...phoneQuery, createdBy: { $in: allOwnerIds } });

        if (record) {
            return `${record.firstname || ""} ${record.lastname || ""}`.trim();
        }
    }

    return null;
}
/** Helper: Parse WhatsApp message content
 */
function parseWhatsAppMessage(msg) {
    const messageType = msg.type;
    let content = {};

    // 🔹 TEXT
    if (messageType === "text") {
        content.text = msg.text?.body;
    }

    // 🔹 MEDIA (image, video, audio, document, sticker, voice)
    if (
        ["image", "video", "audio", "document", "sticker", "voice"].includes(messageType)
    ) {
        const media = msg[messageType];

        content.mediaId = media?.id;
        content.mimeType = media?.mime_type;
        content.caption = media?.caption || "";
        content.sha256 = media?.sha256;

        // document only
        if (messageType === "document") {
            content.fileName = media?.filename;
        }

        // voice / audio
        if (messageType === "voice" || messageType === "audio") {
            content.isVoice = messageType === "voice";
            content.duration = media?.duration;
        }
    }

    // 🔹 CONTACTS ✅ (THIS IS YOUR ISSUE)
    if (messageType === "contacts") {
        content.contacts = msg.contacts || [];
    }

    // 🔹 LOCATION
    if (messageType === "location") {
        content.latitude = msg.location?.latitude;
        content.longitude = msg.location?.longitude;
        content.address = msg.location?.address;
        content.name = msg.location?.name;
    }

    // 🔹 BUTTON (template quick reply tap)
    if (messageType === "button") {
        content.buttonText = msg.button?.text;
        content.buttonPayload = msg.button?.payload;
    }

    // 🔹 INTERACTIVE (buttons / list / flow nfm_reply)
    if (messageType === "interactive") {
        content.interactiveType = msg.interactive?.type;

        if (msg.interactive?.button_reply) {
            content.interactiveId = msg.interactive.button_reply.id;
            content.interactiveTitle = msg.interactive.button_reply.title;
        }

        if (msg.interactive?.list_reply) {
            content.interactiveId = msg.interactive.list_reply.id;
            content.interactiveTitle = msg.interactive.list_reply.title;
        }

        // WhatsApp Flow submission response
        if (msg.interactive?.type === "nfm_reply") {
            console.log("[nfm_reply] raw response_json:", msg.interactive.nfm_reply?.response_json);
            try {
                const parsed = JSON.parse(msg.interactive.nfm_reply?.response_json || "{}");
                if (parsed.encrypted_flow_data && parsed.encrypted_aes_key && parsed.initial_vector) {
                    // Encrypted response — decrypt with RSA private key
                    const privatePem = getPrivateKeyPem();
                    if (privatePem) {
                        try {
                            const { decryptedBody } = decryptFlowRequest(parsed, privatePem);
                            content.flowResponseData = decryptedBody;
                        } catch (decryptErr) {
                            console.error("[webhook:nfm_reply] decryption failed:", decryptErr.message);
                            content.flowResponseData = {};
                        }
                    } else {
                        console.warn("[webhook:nfm_reply] WABA_FLOW_PRIVATE_KEY not set — cannot decrypt response_json");
                        content.flowResponseData = {};
                    }
                } else {
                    // Plain JSON (unencrypted static flow)
                    content.flowResponseData = parsed;
                }
            } catch (_) {
                content.flowResponseData = {};
            }
            content.flowToken = content.flowResponseData?.flow_token || null;
        }
    }

    // 🔹 TEMPLATE MESSAGE
    if (messageType === "template") {
        content.templateName = msg.template?.name;
        content.templateLanguage = msg.template?.language?.code;
        content.templateParams =
            msg.template?.components?.flatMap(c => c.parameters) || [];
    }

    return { messageType, content };
}

/** STEP 4: Webhook to receive messages
 */
function getAttachmentName(msg, mimeType) {
    const ext = mimeType?.split("/")[1] || "bin";

    switch (msg.type) {
        case "document":
            return msg.document?.filename || `document_${Date.now()}.${ext}`;

        case "image":
            return `image_${Date.now()}.${ext}`;

        case "video":
            return `video_${Date.now()}.${ext}`;

        case "audio":
            return `audio_${Date.now()}.${ext}`;

        case "voice":
            return `voice_${Date.now()}.ogg`;

        case "sticker":
            return `sticker_${Date.now()}.webp`;

        default:
            return `file_${Date.now()}.${ext}`;
    }
}

// exports.webhookReceive = async (req, res) => {

//     try {
//         const entry = req.body.entry?.[0];
//         const change = entry?.changes?.[0];
//         const value = change?.value;

//         /* ─────────────────────────────────────────────
// 📌 MESSAGE STATUS UPDATES (sent/delivered/read)
// ───────────────────────────────────────────── */
//         if (Array.isArray(value.statuses) && value.statuses.length > 0) {
//             for (const statusObj of value.statuses) {

//                 const {
//                     id: metaMessageId,
//                     status,
//                     timestamp,
//                     recipient_id,
//                     conversation,
//                     pricing,
//                     errors
//                 } = statusObj;

//                 const statusDate = new Date(timestamp * 1000);

//                 // Dynamic timestamp fields
//                 const statusTimestampUpdate = {
//                     messageStatusTimestamp: statusDate
//                 };

//                 if (status === "sent") {
//                     statusTimestampUpdate.messageSentTimestamp = statusDate;
//                 }

//                 if (status === "delivered") {
//                     statusTimestampUpdate.messageDeliveredTimestamp = statusDate;
//                 }

//                 if (status === "read") {
//                     statusTimestampUpdate.messageReadTimestamp = statusDate;
//                 }

//                 if (status === "failed") {
//                     statusTimestampUpdate.messageFailedTimestamp = statusDate;
//                 }

//                 const updated = await WhatsAppMessage.findOneAndUpdate(
//                     { metaMessageId },
//                     {
//                         status,
//                         ...statusTimestampUpdate,

//                         ...(errors && {
//                             error: {
//                                 code: errors?.[0]?.code,
//                                 message: errors?.[0]?.title
//                             }
//                         })
//                     },
//                     { new: true }
//                 ).lean();


//                 if (!updated) {
//                     continue;
//                 }

//                 const fullMessage = updated;

//                 /* 🔹 REAL-TIME PUSH (Socket/Lambda) */

//                 // 1️⃣ Find all users having same phoneNumberId
//                 const allUsers = await User.find({
//                     "whatsappWaba.phoneNumberId": updated.phoneNumberId
//                 }).select("_id");

//                 // 2️⃣ Extract all userIds
//                 const allUserIds = allUsers.map(u => u._id);

//                 // 3️⃣ Find all websocket connections
//                 const connections = await WsConnection.find({
//                     userId: { $in: allUserIds }
//                 });

//                 if (connections.length > 0) {

//                     const eventPayload = {
//                         type: "message_status_update",
//                         metaMessageId,
//                         status,
//                         recipient_id,
//                         conversationId: updated.conversationId,
//                         timestamp,
//                         message: fullMessage,
//                         connections: connections.map(c => ({
//                             connectionId: c.connectionId
//                         }))
//                     };

//                     await lambdaClient.send(new InvokeCommand({
//                         FunctionName: "waba-webhook",
//                         InvocationType: "RequestResponse",
//                         Payload: JSON.stringify(eventPayload)
//                     }));
//                 }
//             }

//             return res.status(200).send("STATUS_UPDATED");
//         }

//         const contact = value.contacts?.[0];
//         let senderName = "";
//         let originalName = "";
//         let senderWabaID = "";

//         if (contact) {
//             senderName = contact.profile?.name || "";
//             originalName = contact.profile?.name || "";
//             senderWabaID = contact.wa_id || "";
//         }

//         if (!value) {
//             return { statusCode: 200 };
//         }

//         const phoneNumberId = value?.metadata?.phone_number_id?.toString();
//         console.log(`[webhookReceive] incoming message for phoneNumberId: ${phoneNumberId}`);

//         if (!Array.isArray(value.messages) || value.messages.length === 0) {
//             return { statusCode: 200 };
//         }

//         // 1️⃣ Find ALL users (admin + agents)
//         const users = await User.find({
//             "whatsappWaba.phoneNumberId": phoneNumberId
//         }).select("_id role whatsappWaba accessToken");

//         console.log(`[webhookReceive] users found: ${users.map(u => `${u.role}:${u._id}`).join(", ") || "NONE"}`);

//         if (!users.length) {
//             return { statusCode: 200 };
//         }

//         // 2️⃣ Find company admin (message owner) — also support superadmin owning the WhatsApp
//         const companyAdmin = users.find(u => u.role === "companyAdmin") || users.find(u => u.role === "superadmin");

//         console.log(`[webhookReceive] companyAdmin resolved: role=${companyAdmin?.role}, id=${companyAdmin?._id}`);

//         if (!companyAdmin) {
//             return { statusCode: 200 };
//         }

//         // 3️⃣ Extract all userIds
//         const allUserIds = users.map(u => u._id);

//         const crmName = await findNameFromCRM({
//             userId: companyAdmin._id,
//             role: companyAdmin.role,
//             waId: senderWabaID
//         });

//         // ✅ Final senderName decision
//         const finalSenderName = crmName || senderName;

//         // const connections = await WsConnection.find({ userId: user._id });

//         const baseConnections = await WsConnection.find({
//             userId: { $in: allUserIds }
//         });

//         // Also notify all superadmin users so they receive live messages
//         // regardless of which WABA the phone number belongs to
//         const superAdminUsers = await User.find({ role: "superadmin" }).select("_id");
//         const superAdminIds = superAdminUsers.map(u => u._id);
//         const existingConnIds = new Set(baseConnections.map(c => c.connectionId));
//         const superAdminConns = await WsConnection.find({ userId: { $in: superAdminIds } });
//         const extraConns = superAdminConns.filter(c => !existingConnIds.has(c.connectionId));
//         const connections = [...baseConnections, ...extraConns];

//         for (const msg of value.messages || []) {
//             const { messageType, content } = parseWhatsAppMessage(msg);
//             let s3dataurl = "";
//             let attachmentName = "";
//             let mimeType = "";
//             let fileSize = 0;

//             if (content.mediaId) {
//                 const downloaded = await downloadMetaMedia({
//                     mediaId: content.mediaId,
//                     accessToken: companyAdmin.whatsappWaba.accessToken
//                 });

//                 mimeType = downloaded.mimeType;
//                 fileSize = downloaded.buffer.length;

//                 attachmentName = getAttachmentName(msg, mimeType);

//                 const s3Url = await uploadWhatsAppMediaToS3({
//                     userId: companyAdmin._id,
//                     messageType,
//                     buffer: downloaded.buffer,
//                     mimeType,
//                     originalName: attachmentName
//                 });

//                 s3dataurl = s3Url;
//                 content.mimeType = mimeType;
//                 content.fileName = attachmentName;
//                 content.fileSize = fileSize;
//                 content.mediaUrl = s3Url;
//                 content.sha256 = msg[messageType]?.sha256;
//                 content.isVoice = msg.type === "voice";
//             }

//             // Always save to DB regardless of WebSocket connections
//             await WhatsAppMessage.create({
//                 userId: companyAdmin._id,
//                 phoneNumberId,
//                 conversationId: msg.from,
//                 senderName: finalSenderName,
//                 originalName: originalName,
//                 senderWabaId: senderWabaID,
//                 direction: "incoming",
//                 from: msg.from,
//                 to: phoneNumberId,
//                 messageType,
//                 content,
//                 s3dataurl,
//                 attachmentName: attachmentName,
//                 metaMessageId: msg.id,
//                 status: "received",
//                 messageTimestamp: new Date(msg.timestamp * 1000),
//                 raw: msg
//             });

//             await updateChatLastMessage({
//                 userId: companyAdmin._id,
//                 chatNumber: msg.from,
//                 direction: "incoming",
//                 timestamp: new Date(msg.timestamp * 1000)
//             });

//             // Only push real-time event if users are connected via WebSocket
//             if (connections.length > 0) {
//                 const eventPayload = {
//                     whatsappEvent: req.body,
//                     userId: companyAdmin._id.toString(),
//                     finalSenderName: finalSenderName,
//                     s3dataurl,
//                     attachmentName,
//                     connections: connections.map(c => ({
//                         connectionId: c.connectionId
//                     }))
//                 };

//                 await lambdaClient.send(new InvokeCommand({
//                     FunctionName: "waba-webhook",
//                     InvocationType: "RequestResponse",
//                     Payload: JSON.stringify(eventPayload)
//                 }));
//             }
//         }
//         res.status(200).send("EVENT_RECEIVED");
//     } catch (err) {
//         res.sendStatus(200);
//     }
// };


exports.webhookReceive = async (req, res) => {

    console.log("============================================");
    console.log("[WEBHOOK] HIT — Meta called local backend");
    console.log("[WEBHOOK] body:", JSON.stringify(req.body, null, 2));
    console.log("============================================");

    try {
        const entry = req.body.entry?.[0];
        const change = entry?.changes?.[0];
        const value = change?.value;

        /* ─────────────────────────────────────────────
📌 MESSAGE STATUS UPDATES (sent/delivered/read)
───────────────────────────────────────────── */
        if (Array.isArray(value.statuses) && value.statuses.length > 0) {
            for (const statusObj of value.statuses) {

                const {
                    id: metaMessageId,
                    status,
                    timestamp,
                    recipient_id,
                    conversation,
                    pricing,
                    errors
                } = statusObj;

                const statusDate = new Date(timestamp * 1000);

                // Dynamic timestamp fields
                const statusTimestampUpdate = {
                    messageStatusTimestamp: statusDate
                };

                if (status === "sent") {
                    statusTimestampUpdate.messageSentTimestamp = statusDate;
                }

                if (status === "delivered") {
                    statusTimestampUpdate.messageDeliveredTimestamp = statusDate;
                }

                if (status === "read") {
                    statusTimestampUpdate.messageReadTimestamp = statusDate;
                }

                if (status === "failed") {
                    statusTimestampUpdate.messageFailedTimestamp = statusDate;
                }

                const updated = await WhatsAppMessage.findOneAndUpdate(
                    { metaMessageId },
                    {
                        status,
                        ...statusTimestampUpdate,

                        ...(errors && {
                            error: {
                                code: errors?.[0]?.code,
                                message: errors?.[0]?.title
                            }
                        })
                    },
                    { new: true }
                ).lean();


                if (!updated) {
                    continue;
                }

                const fullMessage = updated;

                /* 🔹 REAL-TIME PUSH (Socket/Lambda) */

                // 1️⃣ Find all users having same phoneNumberId
                const allUsers = await User.find({
                    "whatsappWaba.phoneNumberId": updated.phoneNumberId
                }).select("_id");

                // 2️⃣ Extract all userIds
                const allUserIds = allUsers.map(u => u._id);

                // 3️⃣ Find all websocket connections
                const connections = await WsConnection.find({
                    userId: { $in: allUserIds }
                });

                console.log(`[webhook:status] metaMessageId=${metaMessageId} status=${status} connections=${connections.length}`);

                if (connections.length > 0) {

                    const eventPayload = {
                        type: "message_status_update",
                        metaMessageId,
                        status,
                        recipient_id,
                        conversationId: updated.conversationId,
                        timestamp,
                        message: fullMessage,
                        connections: connections.map(c => ({
                            connectionId: c.connectionId
                        }))
                    };

                    try {
                        const lambdaRes = await lambdaClient.send(new InvokeCommand({
                            FunctionName: "waba-webhook",
                            InvocationType: "RequestResponse",
                            Payload: JSON.stringify(eventPayload)
                        }));
                        const lambdaBody = lambdaRes.Payload ? JSON.parse(Buffer.from(lambdaRes.Payload).toString()) : null;
                        console.log(`[webhook:status] lambda invoke statusCode=${lambdaRes.StatusCode} FunctionError=${lambdaRes.FunctionError || "none"} body=`, lambdaBody);
                    } catch (lambdaErr) {
                        console.error("[webhook:status] lambda invoke failed:", lambdaErr.message);
                    }
                } else {
                    console.log(`[webhook:status] NO active WsConnections for phoneNumberId=${updated.phoneNumberId} — status update not pushed real-time`);
                }
            }

            return res.status(200).send("STATUS_UPDATED");
        }

        const contact = value.contacts?.[0];
        let senderName = "";
        let originalName = "";
        let senderWabaID = "";

        if (contact) {
            senderName = contact.profile?.name || "";
            originalName = contact.profile?.name || "";
            senderWabaID = contact.wa_id || "";
        }

        if (!value) {
            return res.sendStatus(200);
        }

        console.log("valueasdfgh", value);

        const phoneNumberId = value?.metadata?.phone_number_id?.toString();

        if (!Array.isArray(value.messages) || value.messages.length === 0) {
            return res.sendStatus(200);
        }

        // 1️⃣ Find ALL users (admin + agents)
        const users = await User.find({
            "whatsappWaba.phoneNumberId": phoneNumberId
        }).select("_id role whatsappWaba accessToken externalCallbackUrl");

        console.log("usersasdfgh", users);

        if (!users.length) {
            return res.sendStatus(200);
        }

        // 2️⃣ Find company admin (message owner)
        // const companyAdmin = users.find(u => u.role === "companyAdmin");

        // if (!companyAdmin) {
        //     return { statusCode: 200 };
        // }

        // 2️⃣ Find message owner (priority: companyAdmin → superadmin)
        const messageOwner =
            users.find(u => u.role === "companyAdmin") ||
            users.find(u => u.role === "superadmin");

        if (!messageOwner) {
            return res.sendStatus(200);
        }

        console.log("messageOwner", messageOwner);

        // 3️⃣ Extract all userIds
        const allUserIds = users.map(u => u._id);

        const crmName = await findNameFromCRM({
            userId: messageOwner._id,
            role: messageOwner.role,
            waId: senderWabaID
        });

        // ✅ Final senderName decision
        const finalSenderName = crmName || senderName;

        // const connections = await WsConnection.find({ userId: user._id });

        const connections = await WsConnection.find({
            userId: { $in: allUserIds }
        });

        console.log(`[WEBHOOK] WsConnections found: ${connections.length} for userIds: ${allUserIds.join(",")}`);
        if (connections.length === 0) {
            console.log("[WEBHOOK] ⚠️  NO active WebSocket connections — real-time push SKIPPED");
        } else {
            console.log("[WEBHOOK] Active connectionIds:", connections.map(c => c.connectionId));
        }

        for (const msg of value.messages || []) {
            console.log(`[webhook:raw] msgId=${msg.id} raw_type=${msg.type} from=${msg.from} context=${JSON.stringify(msg.context || null)} button=${JSON.stringify(msg.button || null)}`);
            const { messageType, content } = parseWhatsAppMessage(msg);
            console.log(`[webhook:parsed] msgId=${msg.id} messageType=${messageType} content=${JSON.stringify(content)}`);
            let s3dataurl = "";
            let attachmentName = "";
            let mimeType = "";
            let fileSize = 0;

            if (content.mediaId) {
                console.log(`[webhook:media] downloading media msgId=${msg.id} mediaId=${content.mediaId} type=${messageType}`);
                try {
                    const downloaded = await downloadMetaMedia({
                        mediaId: content.mediaId,
                        accessToken: messageOwner.whatsappWaba.accessToken
                    });

                    mimeType = downloaded.mimeType;
                    fileSize = downloaded.buffer.length;
                    console.log(`[webhook:media] downloaded msgId=${msg.id} mimeType=${mimeType} size=${fileSize}B`);

                    attachmentName = getAttachmentName(msg, mimeType);
                    console.log(`[webhook:media] uploading to S3 msgId=${msg.id} fileName=${attachmentName}`);

                    const s3Url = await uploadWhatsAppMediaToS3({
                        userId: messageOwner._id,
                        messageType,
                        buffer: downloaded.buffer,
                        mimeType,
                        originalName: attachmentName
                    });

                    s3dataurl = s3Url;
                    content.mimeType = mimeType;
                    content.fileName = attachmentName;
                    content.fileSize = fileSize;
                    content.mediaUrl = s3Url;
                    content.sha256 = msg[messageType]?.sha256;
                    content.isVoice = msg.type === "voice";
                    console.log(`[webhook:media] S3 upload done msgId=${msg.id} url=${s3Url}`);
                } catch (mediaErr) {
                    console.error(`[webhook:media] failed to download/upload media for msg ${msg.id}:`, mediaErr?.response?.data || mediaErr.message);
                }
            }

            // Attach flow name for nfm_reply so the chat UI can display it
            if (messageType === "interactive" && content.interactiveType === "nfm_reply" && content.flowToken) {
                try {
                    const sessionId = content.flowToken.substring(0, 24);
                    const session = await WabaFlowSession.findById(sessionId).select("flow currentNodeId").lean();
                    if (session?.flow && session?.currentNodeId) {
                        const wabaFlow = await WabaFlow.findById(session.flow).select("nodes").lean();
                        const node = (wabaFlow?.nodes || []).find(n => n.id === session.currentNodeId);
                        const metaFlowDbId = node?.data?.metaFlowDbId;
                        if (metaFlowDbId) {
                            const mf = await MetaFlow.findById(metaFlowDbId).select("name").lean();
                            if (mf?.name) content.flowName = mf.name;
                        }
                    }
                } catch (_) {}
            }

            // Always save to DB regardless of WebSocket connections
            await WhatsAppMessage.create({
                userId: messageOwner._id,
                phoneNumberId,
                conversationId: msg.from,
                senderName: finalSenderName,
                originalName: originalName,
                senderWabaId: senderWabaID,
                direction: "incoming",
                from: msg.from,
                to: phoneNumberId,
                messageType,
                content,
                s3dataurl,
                attachmentName: attachmentName,
                metaMessageId: msg.id,
                status: "received",
                messageTimestamp: new Date(msg.timestamp * 1000),
                raw: msg
            });
            console.log(`[webhook:db_saved] msgId=${msg.id} messageType=${messageType} buttonText=${content.buttonText || "n/a"}`);

            await updateChatLastMessage({
                userId: messageOwner._id,
                chatNumber: msg.from,
                direction: "incoming",
                timestamp: new Date(msg.timestamp * 1000)
            });

            // Track quick reply button clicks against the originating template
            if (messageType === "button" && content.buttonText && msg.context?.id) {
                try {
                    const originalMsg = await WhatsAppMessage.findOne({
                        userId: messageOwner._id,
                        metaMessageId: msg.context.id,
                        messageType: "template",
                    }).lean();
                    const templateName = originalMsg?.content?.template?.name;
                    if (templateName) {
                        await WabaTemplate.updateOne(
                            { user: messageOwner._id, name: templateName, "buttonClicks.buttonText": content.buttonText },
                            { $inc: { "buttonClicks.$.count": 1 } }
                        );
                        await WabaTemplate.updateOne(
                            { user: messageOwner._id, name: templateName, "buttonClicks.buttonText": { $ne: content.buttonText } },
                            { $push: { buttonClicks: { buttonText: content.buttonText, count: 1 } } }
                        );
                    }
                } catch (analyticsErr) {
                    console.error("[webhook:analytics] failed to track button click:", analyticsErr.message);
                }
            }

            // ── Consent resolution: fire callback to external CRM when contact replies ──
            if (messageType === "button" && content.buttonText) {
                try {
                    const consentQuery = msg.context?.id
                        ? { companyAdminId: messageOwner._id, metaMessageId: msg.context.id, status: "pending" }
                        : { companyAdminId: messageOwner._id, phone: msg.from, status: "pending" };
                    const pendingConsent = await ConsentRequest.findOne(consentQuery).sort({ createdAt: -1 });

                    if (pendingConsent) {
                        const isYes = content.buttonText.toLowerCase() === pendingConsent.yesButtonText.toLowerCase();
                        const resolvedStatus = isYes ? "yes" : "no";

                        await ConsentRequest.findByIdAndUpdate(pendingConsent._id, {
                            status: resolvedStatus,
                            buttonText: content.buttonText,
                            respondedAt: new Date()
                        });

                        // Fire-and-forget — do not await, CRM failure must not block webhook
                        const consentCallbackUrl = messageOwner.externalCallbackUrl;
                        axios.post(consentCallbackUrl, {
                            externalLeadId: pendingConsent.externalLeadId,
                            phone:          pendingConsent.phone,
                            consent:        resolvedStatus,
                            buttonText:     content.buttonText,
                            respondedAt:    new Date().toISOString(),
                            consentId:      pendingConsent._id
                        }, { timeout: 10000 }).catch(err =>
                            console.error(`[consent:callback] POST to ${consentCallbackUrl} failed:`, err.message)
                        );

                        console.log(`[consent] resolved phone=${msg.from} status=${resolvedStatus}`);
                    }
                } catch (consentErr) {
                    console.error("[consent] resolution error:", consentErr.message);
                }
            } else if (messageType === "text" && content.text?.trim().toLowerCase() === "stop") {
                try {
                    const pendingConsent = await ConsentRequest.findOne({
                        companyAdminId: messageOwner._id,
                        phone: msg.from,
                        status: "pending"
                    }).sort({ createdAt: -1 });
                    if (pendingConsent) {
                        await ConsentRequest.findByIdAndUpdate(pendingConsent._id, {
                            status: "no",
                            buttonText: content.text.trim(),
                            respondedAt: new Date()
                        });
                        const stopCallbackUrl = messageOwner.externalCallbackUrl;
                        axios.post(stopCallbackUrl, {
                            externalLeadId: pendingConsent.externalLeadId,
                            phone:          pendingConsent.phone,
                            consent:        "no",
                            buttonText:     content.text.trim(),
                            respondedAt:    new Date().toISOString(),
                            consentId:      pendingConsent._id
                        }, { timeout: 10000 }).catch(err =>
                            console.error(`[consent:callback] POST to ${stopCallbackUrl} failed:`, err.message)
                        );
                        console.log(`[consent] STOP received phone=${msg.from} status=no`);
                    }
                } catch (consentErr) {
                    console.error("[consent] STOP resolution error:", consentErr.message);
                }
            }

            console.log(`[webhook:msg] from=${msg.from} type=${messageType} connections=${connections.length}`);

            // ── Flow Engine: handle basic replies + active flow sessions ──
            try {
              const { handleIncomingMessage } = require("../services/wabaFlowEngine");
              // messageOwner is always companyAdmin or superadmin — both own their resources under their own _id
              const companyAdminId = messageOwner._id;
              // Pass both parsed content AND raw msg so engine can read text either way
              const enginePayload = { ...content, _raw: msg, _msgText: messageType === "text" ? (msg.text?.body || content.text || "") : "" };
              console.log(`[flowEngine] calling handleIncomingMessage companyAdminId=${companyAdminId} from=${msg.from} type=${messageType} msgText="${enginePayload._msgText}"`);
              await handleIncomingMessage(companyAdminId, msg.from, messageType, enginePayload, senderName);
            } catch (flowErr) {
              console.error("[flowEngine] error:", flowErr.message, flowErr.stack);
            }

            // Only push real-time event if users are connected via WebSocket
            if (connections.length > 0) {
                const eventPayload = {
                    whatsappEvent: req.body,
                    userId: messageOwner._id.toString(),
                    finalSenderName: finalSenderName,
                    s3dataurl,
                    attachmentName,
                    connections: connections.map(c => ({
                        connectionId: c.connectionId
                    }))
                };

                try {
                    const lambdaRes = await lambdaClient.send(new InvokeCommand({
                        FunctionName: "waba-webhook",
                        InvocationType: "RequestResponse",
                        Payload: JSON.stringify(eventPayload)
                    }));
                    const lambdaBody = lambdaRes.Payload ? JSON.parse(Buffer.from(lambdaRes.Payload).toString()) : null;
                    console.log(`[webhook:msg] lambda invoke statusCode=${lambdaRes.StatusCode} FunctionError=${lambdaRes.FunctionError || "none"} body=`, lambdaBody);
                } catch (lambdaErr) {
                    console.error("[webhook:msg] lambda invoke failed:", lambdaErr.message);
                }
            } else {
                console.log(`[webhook:msg] NO active WsConnections for users=${allUserIds.join(",")} — message not pushed real-time`);
            }
        }
        res.status(200).send("EVENT_RECEIVED");
    } catch (err) {
        console.error("[webhook:receive] unhandled error:", err.message, err.stack);
        res.sendStatus(200);
    }
};
 

/** STEP 5: Send Text Message
 */
exports.sendTextMessage = async (req, res) => {
    try {
        const { to, text, name } = req.body;
        const userId = req.user?._id;

        // 1️⃣ Basic validation
        if (!to || !text) {
            return res.status(400).json({
                success: false,
                message: "'to' and 'text' are required",
            });
        }

        // 2️⃣ Fetch user
        const user = await User.findById(userId);

        if (!user) {
            return res.status(404).json({
                success: false,
                message: "User not found",
            });
        }

        let companyAdminDetails;
        let companyAdminId;


        if (user.role == "user") {
            companyAdminId = user.createdByWhichCompanyAdmin;

            companyAdminDetails = await User.findById(companyAdminId);
        } else if (user.role == "companyAdmin" || user.role == "superadmin") {
            companyAdminDetails = user;
        }

        if (!companyAdminDetails) {
            return res.status(400).json({ success: false, message: "User account not found" });
        }

        const { phoneNumberId, accessToken } = companyAdminDetails.whatsappWaba || {};

        // 3️⃣ Validate WABA config
        if (!phoneNumberId || !accessToken) {
            return res.status(400).json({
                success: false,
                message: "WhatsApp WABA is not configured for this user",
            });
        }

        // 4️⃣ Prepare request
        const url = `${META_GRAPH_URL}/${phoneNumberId}/messages`;

        const payload = {
            messaging_product: "whatsapp",
            to,
            type: "text",
            text: { body: text },
        };

        // 5️⃣ Send message
        const response = await axios.post(url, payload, {
            headers: {
                Authorization: `Bearer ${accessToken}`,
                "Content-Type": "application/json",
            },
        });

        // 6️⃣ Extract Meta message ID
        const metaMessageId = response.data?.messages?.[0]?.id || null;

        // 7️⃣ Save outgoing message in DB
        await WhatsAppMessage.create({
            userId: companyAdminDetails._id,
            phoneNumberId,
            conversationId: to,              // chat grouping
            senderName: name || to, // business name/number
            direction: "outgoing",
            from: companyAdminDetails.whatsappWaba.phoneNumber, // business number
            to,
            messageType: "text",
            content: {
                text: text
            },
            metaMessageId,
            status: "sent",
            messageTimestamp: new Date(),
            raw: response.data
        });

        await updateChatLastMessage({
            userId: companyAdminDetails._id,
            chatNumber: to,
            direction: "outgoing",
            timestamp: new Date()
        });

        const phoneNumberObj = parsePhoneNumberFromString("+" + to);

        if (!phoneNumberObj) {
            return res.status(400).json({
                success: false,
                message: "Invalid phone number format",
            });
        }

        const countryCode = phoneNumberObj.countryCallingCode; // e.g. 91
        const number = phoneNumberObj.nationalNumber;

        let contact = await Contact.findOne({
            phoneNumbers: {
                $elemMatch: {
                    countryCode: countryCode,
                    number: number,
                },
            },
            createdBy: companyAdminDetails._id,
        });

        let lead = null;

        if (!contact) {
            lead = await Lead.findOne({
                phoneNumbers: {
                    $elemMatch: {
                        countryCode: countryCode,
                        number: number,
                    },
                },
                createdBy: companyAdminDetails._id,
            });
        }

        const activityData = {
            action: "Text message sent",
            type: "whatsapp",
            title: "WhatsApp Message",
            description: "Whatsapp Text Message sent",
            timestamp: new Date(),
        };

        if (contact) {
            contact.activities.push(activityData);
            await contact.save();
        }
        else if (lead) {
            lead.activities.push(activityData);
            await lead.save();
        }

        // 6️⃣ Success response
        res.json({
            success: true,
            message: "Message sent successfully",
            data: response.data,
        });

    } catch (error) {
        // Axios / Meta API error
        if (error.response) {
            return res.status(400).json({
                success: false,
                message: "Failed to send WhatsApp message",
                metaError: error.response.data,
            });
        }

        // Network / unknown error

        res.status(500).json({
            success: false,
            message: "Internal server error",
        });
    } finally {
    }
};

/** STEP 6: Upload Media
 */

/** Helper: Build WhatsApp message payload
 */
function buildWhatsAppPayload({ to, type, text, mediaId, caption, filename }) {
    const base = {
        messaging_product: "whatsapp",
        to,
        type
    };

    switch (type) {
        case "text":
            return {
                ...base,
                text: { body: text }
            };

        case "image":
            return {
                ...base,
                image: { id: mediaId, caption }
            };

        case "video":
            return {
                ...base,
                video: { id: mediaId, caption }
            };

        case "audio":
            return {
                ...base,
                audio: { id: mediaId }
            };

        case "document":
            return {
                ...base,
                document: {
                    id: mediaId,
                    caption,
                    filename // ✅ THIS FIXES "Untitled"
                }
            };

        case "sticker":
            return {
                ...base,
                sticker: { id: mediaId }
            };

        default:
            throw new Error("Unsupported message type");
    }
}

exports.sendMessage = async (req, res) => {
    try {
        const { to, type, text, caption, name } = req.body;
        const file = req.file; // multer
        const userId = req.user._id;

        if (!to || !type) {
            return res.status(400).json({ success: false, message: "to & type required" });
        }

        const user = await User.findById(userId);


        let companyAdminDetails;
        let companyAdminId;


        if (user.role == "user") {
            companyAdminId = user.createdByWhichCompanyAdmin;

            companyAdminDetails = await User.findById(companyAdminId);
        } else if (user.role == "companyAdmin" || user.role == "superadmin") {
            companyAdminDetails = user;
        }

        if (!companyAdminDetails) {
            return res.status(400).json({ success: false, message: "User account not found" });
        }

        companyAdminId = companyAdminDetails._id;

        const { phoneNumberId, accessToken, phoneNumber } = companyAdminDetails.whatsappWaba || {};

        // let mediaId = null;
        let mediaId = null;
        let s3dataurl = "";
        let mimeType = null;
        let fileSize = null;
        let attachmentName = "";

        // 🔹 STEP 1: Upload media if NOT text
        if (type !== "text") {
            if (!file) {
                return res.status(400).json({
                    success: false,
                    message: "File required for media message"
                });
            }

            let uploadBuffer = file.buffer;
            let uploadMime = file.mimetype;
            let uploadName = file.originalname;

            const form = new FormData();
            form.append("file", uploadBuffer, {
                filename: uploadName,
                contentType: uploadMime
            });
            form.append("type", uploadMime);
            form.append("messaging_product", "whatsapp");

            const uploadRes = await axios.post(
                `${META_GRAPH_URL}/${phoneNumberId}/media`,
                form,
                {
                    headers: {
                        Authorization: `Bearer ${accessToken}`,
                        ...form.getHeaders()
                    }
                }
            );

            mediaId = uploadRes.data.id;

            // 🔥 NEW: upload same file to S3
            s3dataurl = await uploadWhatsAppMediaToS3({
                companyAdminId,
                messageType: type,
                buffer: uploadBuffer,
                mimeType: uploadMime,
                originalName: uploadName
            });

            mimeType = file.mimetype;
            fileSize = file.size;
        }

        // 🔹 STEP 2: Build payload
        const payload = buildWhatsAppPayload({
            to,
            type,
            text,
            mediaId,
            caption,
            filename: file?.originalname // 👈 THIS IS KEY
        });

        attachmentName = file?.originalname || "";

        // 🔹 STEP 3: Send message
        const response = await axios.post(
            `${META_GRAPH_URL}/${phoneNumberId}/messages`,
            payload,
            {
                headers: {
                    Authorization: `Bearer ${accessToken}`,
                    "Content-Type": "application/json"
                }
            }
        );

        const metaMessageId = response.data?.messages?.[0]?.id;

        // 🔹 STEP 4: Save to DB
        await WhatsAppMessage.create({
            userId: companyAdminId,
            phoneNumberId,
            conversationId: to,
            senderName: name || phoneNumber,
            direction: "outgoing",
            from: phoneNumber,
            to,
            messageType: type,
            s3dataurl: s3dataurl,
            attachmentName: attachmentName,
            content: {
                text,
                mediaId,
                fileSize,
                mimeType: mimeType,
                fileName: attachmentName,
                caption
            },
            metaMessageId,
            status: "sent",
            messageTimestamp: new Date(),
            raw: response.data
        });

        await updateChatLastMessage({
            userId: companyAdminId,
            chatNumber: to,
            direction: "outgoing",
            timestamp: new Date()
        });

        const phoneNumberObj = parsePhoneNumberFromString("+" + to);

        if (!phoneNumberObj) {
            return res.status(400).json({
                success: false,
                message: "Invalid phone number format",
            });
        }

        const countryCode = phoneNumberObj.countryCallingCode; // e.g. 91
        const number = phoneNumberObj.nationalNumber;

        let contact = await Contact.findOne({
            phoneNumbers: {
                $elemMatch: {
                    countryCode: countryCode,
                    number: number,
                },
            },
            createdBy: companyAdminId,
        });

        let lead = null;

        if (!contact) {
            lead = await Lead.findOne({
                phoneNumbers: {
                    $elemMatch: {
                        countryCode: countryCode,
                        number: number,
                    },
                },
                createdBy: companyAdminId,
            });
        }

        const activityData = {
            action: `${type} message sent`,
            type: "whatsapp",
            title: "WhatsApp Message",
            description: `Whatsapp ${type} Message sent`,
            timestamp: new Date(),
        };

        if (contact) {
            contact.activities.push(activityData);
            await contact.save();
        }
        else if (lead) {
            lead.activities.push(activityData);
            await lead.save();
        }


        // 🔹 cleanup temp file
        if (file?.path) fs.unlinkSync(file.path);

        res.json({
            status: "success",
            mediaId,            // 👈 optional, useful
            metaMessageId,
            message: "Message sent successfully",
            s3dataurl,
            attachmentName: attachmentName,
            fileSize,
            data: response.data
        });

    } catch (err) {
        res.status(500).json({ success: false });
    }
};

/**
 * SEND WHATSAPP TEMPLATE MESSAGE (FINAL & SAFE)
 */
exports.sendTemplateMessage = async (req, res) => {
    try {
        const {
            to,
            templateId,
            params = {},
            name: messageName // 👈 your custom identity name
        } = req.body;

        const userId = req.user._id;

        if (!to || !templateId) {
            return res.status(400).json({
                success: false,
                message: "`to` and `templateId` required"
            });
        }

        /* ───────── USER / WABA ───────── */
        const user = await User.findById(userId);

        let companyAdminDetails;

        let companyAdminId;

        if (user.role == "user") {
            companyAdminId = user.createdByWhichCompanyAdmin;

            companyAdminDetails = await User.findById(companyAdminId);
        } else if (user.role == "companyAdmin") {
            companyAdminDetails = user;
        } else if (user.role === "superadmin") {
            companyAdminDetails = user;
        }

        if (!companyAdminDetails) {
            return res.status(400).json({ success: false, message: "User account not found" });
        }

        companyAdminId = companyAdminDetails._id;

        if (!companyAdminDetails?.whatsappWaba) {
            return res.status(400).json({
                success: false,
                message: "WABA not connected"
            });
        }

        const { phoneNumberId, accessToken } = companyAdminDetails.whatsappWaba;

        /* ───────── TEMPLATE ───────── */
        const template = await WabaTemplate.findById(templateId);

        if (!template) {
            return res.status(404).json({
                success: false,
                message: "Template not found"
            });
        }

        /* ───────── BUILD COMPONENTS ───────── */
        const components = [];

        /* ===== HEADER ===== */
        const header = template.components.find(c => c.type === "HEADER");

        if (header) {
            const hasVars = /{{.*?}}/.test(header.text || "");

            if (header.format === "TEXT" && hasVars && params.header) {
                components.push({
                    type: "header",
                    parameters: [{ type: "text", text: params.header }]
                });
            }

            if (header.format === "IMAGE" && header.media?.s3Url) {
                components.push({
                    type: "header",
                    parameters: [{
                        type: "image",
                        image: { link: header.media.s3Url }
                    }]
                });
            }

            if (header.format === "VIDEO" && header.media?.s3Url) {
                components.push({
                    type: "header",
                    parameters: [{
                        type: "video",
                        video: { link: header.media.s3Url }
                    }]
                });
            }

            if (header.format === "DOCUMENT" && header.media?.s3Url) {
                components.push({
                    type: "header",
                    parameters: [{
                        type: "document",
                        document: {
                            link: header.media.s3Url,
                            filename: header.media.fileName || "file"
                        }
                    }]
                });
            }
        }

        const body = template.components.find(c => c.type === "BODY");

        if (body) {
            const hasVars = /{{.*?}}/.test(body.text || "");

            if (hasVars) {

                const namedExamples = body.example?.body_text_named_params || [];
                const isNamed =
                    template.parameter_format?.toUpperCase() === "NAMED" ||
                    namedExamples.length > 0;

                /* ===== NAMED PARAMS ===== */
                if (isNamed && namedExamples.length > 0) {
                    components.push({
                        type: "body",
                        parameters: namedExamples.map((ex, i) => ({
                            type: "text",
                            parameter_name: ex.param_name,
                            text: params.body?.[i] || ""
                        }))
                    });
                }

                /* ===== POSITIONAL PARAMS ===== */
                else if (!isNamed) {
                    components.push({
                        type: "body",
                        parameters: (params.body || []).map(t => ({
                            type: "text",
                            text: t
                        }))
                    });
                }
            }
        }

        /* ===== BUTTONS ===== */
        const buttons = template.components.find(c => c.type === "BUTTONS");

        if (buttons?.buttons?.length) {
            buttons.buttons.forEach((btn, index) => {

                // QUICK REPLY
                if (btn.type === "QUICK_REPLY") {
                    components.push({
                        type: "button",
                        sub_type: "quick_reply",
                        index,
                        parameters: [{
                            type: "payload",
                            payload: btn.text
                        }]
                    });
                }

                // URL
                if (btn.type === "URL") {
                    const hasVars = /{{.*?}}/.test(btn.url || "");

                    if (hasVars && params.buttons?.[index]) {
                        components.push({
                            type: "button",
                            sub_type: "url",
                            index,
                            parameters: [{
                                type: "text",
                                text: params.buttons[index]
                            }]
                        });
                    }
                }

                // COPY CODE
                if (btn.type === "COPY_CODE") {
                    const code = params.buttons?.[index] || btn.example;

                    if (code) {
                        components.push({
                            type: "button",
                            sub_type: "copy_code",
                            index,
                            parameters: [{
                                type: "coupon_code",
                                coupon_code: code
                            }]
                        });
                    }
                }

                // PHONE NUMBER (Meta = voice_call)
                if (btn.type === "PHONE_NUMBER") {
                    components.push({
                        type: "button",
                        sub_type: "voice_call",
                        index
                    });
                }

                // FLOW
                if (btn.type === "FLOW") {
                    const flowParam = params.buttons?.[index];
                    if (flowParam) {
                        components.push({
                            type: "button",
                            sub_type: "flow",
                            index,
                            parameters: [flowParam]
                        });
                    }
                }
            });
        }

        /* ───────── PAYLOAD ───────── */
        const payload = {
            messaging_product: "whatsapp",
            to,
            type: "template",
            template: {
                name: template.name,
                language: { code: template.language || "en_US" },
                ...(components.length && { components })
            }
        };

        console.dir(payload, { depth: null });
        console.log("[send-template] phoneNumberId:", phoneNumberId);
        console.log("[send-template] accessToken (first 20):", accessToken?.substring(0, 20) + "...");
        console.log("[send-template] companyAdminId:", companyAdminId);

        /* ───────── SEND ───────── */
        const { data } = await axios.post(
            `https://graph.facebook.com/v19.0/${phoneNumberId}/messages`,
            payload,
            {
                headers: {
                    Authorization: `Bearer ${accessToken}`,
                    "Content-Type": "application/json"
                }
            }
        );

        /* ───────── STORE MESSAGE ───────── */
        await WhatsAppMessage.create({
            userId: companyAdminId,
            to,
            from: phoneNumberId,
            phoneNumberId,
            senderName: messageName, // 👈 STORED HERE
            direction: "outgoing",
            messageType: "template",
            conversationId: to,
            metaMessageId: data.messages?.[0]?.id,
            messageTimestamp: new Date(),
            content: {
                template: {
                    name: template.name,
                    language: template.language,

                    // full template structure
                    components: template.components,

                    // params used while sending
                    params,

                    // optional resolved preview
                    resolved: {
                        header: params.header || null,
                        body: Array.isArray(params.body)
                            ? params.body.join(" ")
                            : null,
                        buttons: []
                    }
                }
            },
            status: "sent",
            raw: data
        });

        await updateChatLastMessage({
            userId: companyAdminId,
            chatNumber: to,
            direction: "outgoing",
            timestamp: new Date()
        });


        const phoneNumberObj = parsePhoneNumberFromString("+" + to);

        if (!phoneNumberObj) {
            return res.status(400).json({
                success: false,
                message: "Invalid phone number format",
            });
        }

        const countryCode = phoneNumberObj.countryCallingCode; // e.g. 91
        const number = phoneNumberObj.nationalNumber;

        let contact = await Contact.findOne({
            phoneNumbers: {
                $elemMatch: {
                    countryCode: countryCode,
                    number: number,
                },
            },
            createdBy: companyAdminId,
        });

        let lead = null;

        if (!contact) {
            lead = await Lead.findOne({
                phoneNumbers: {
                    $elemMatch: {
                        countryCode: countryCode,
                        number: number,
                    },
                },
                createdBy: companyAdminId,
            });
        }

        const activityData = {
            action: "Template message sent",
            type: "whatsapp",
            title: "WhatsApp Message",
            description: `Whatsapp Template Message sent`,
            timestamp: new Date(),
        };

        if (contact) {
            contact.activities.push(activityData);
            await contact.save();
        }
        else if (lead) {
            lead.activities.push(activityData);
            await lead.save();
        }

        return res.json({ success: true, data });

    } catch (error) {
        console.error("[send-template] error:", error.response?.data || error.message);
        return res.status(500).json({
            success: false,
            error: error.response?.data || error.message
        });
    }
};

const extractNumbersWithNames = (records, type = "contact") => {
    const data = [];

    records.forEach(r => {

        const firstName = r.firstname || "";
        const lastName = r.lastname || "";

        let name = `${firstName} ${lastName}`.trim();

        if (!name) {
            name = r.company || "Unknown";
        }

        r.phoneNumbers?.forEach(p => {
            if (p.number) {
                data.push({
                    number: `${p.countryCode || ""}${p.number}`,
                    name,
                    firstName,
                    lastName,
                    company: r.company || "",
                    email: r.emailAddresses?.[0] || "",
                    phone: `${p.countryCode || ""}${p.number}`,
                });
            }
        });

    });

    return data;
};

const resolveDynamicParams = (params = {}, recipient, defaults = {}) => {

    const resolved = { ...params };

    const fieldMap = {
        "{{first_name}}":   recipient.firstName,
        "{{last_name}}":    recipient.lastName,
        "{{full_name}}":    recipient.name,
        "{{company}}":      recipient.company,
        "{{company_name}}": recipient.company,
        "{{phone}}":        recipient.phone,
        "{{email}}":        recipient.email,
    };

    /* ===== BODY PARAMS ===== */
    if (Array.isArray(params.body)) {
        resolved.body = params.body.map(p => {
            const contactValue = fieldMap[p];
            if (contactValue) return contactValue;

            // Extract field name from {{field_name}}
            const fieldMatch = p.match(/^{{(.+)}}$/);
            if (fieldMatch) {
                const fieldName = fieldMatch[1];
                // Check per-contact extraFields from Excel first, then defaults
                if (recipient.extraFields && recipient.extraFields[fieldName]) {
                    return recipient.extraFields[fieldName];
                }
                return defaults[fieldName] || "";
            }

            return p; // static value
        });
    }

    return resolved;
};

exports.sendTemplateBulkMessage = async (req, res) => {
    try {
        const {
            // to,
            templateId,
            campaignName,
            params = {},
            defaults = {},
            groupName = [],
            excelNumbers = [],   // [{name, number}] from Excel upload
            schedule = "",
            name: messageName
        } = req.body;

        if (!campaignName) {
            return res.status(400).json({
                success: false,
                message: "campaignName is required",
            });
        }

        const userId = req.user._id;

        /* ───────── VALIDATION ───────── */
        if (!templateId) {
            return res.status(400).json({
                success: false,
                message: "`templateId` required"
            });
        }

        // Normalize numbers to array
        /* ───────── USER / WABA ───────── */
        const user = await User.findById(userId);

        let companyAdminDetails;

        let companyAdminId;

        if (user.role == "user") {
            companyAdminId = user.createdByWhichCompanyAdmin;

            companyAdminDetails = await User.findById(companyAdminId);
        } else if (user.role == "companyAdmin") {
            companyAdminDetails = user;
        }

        companyAdminId = companyAdminDetails._id;

        /* ───────── RESOLVE CREATED BY IDS ───────── */

        let allowedUserIds = [];

        if (user.role === "companyAdmin") {
            // Admin sees only his own contacts
            allowedUserIds = [companyAdminId];
        } else if (user.role === "user") {
            // Agent sees both:
            // 1. Company Admin contacts
            // 2. His own contacts
            allowedUserIds = [companyAdminId, user._id];
        }

        if (!companyAdminDetails?.whatsappWaba) {
            return res.status(400).json({
                success: false,
                message: "WABA not connected"
            });
        }

        const { phoneNumberId, accessToken } = companyAdminDetails.whatsappWaba;

        /* ───────── TEMPLATE ───────── */
        const template = await WabaTemplate.findById(templateId);

        if (!template) {
            return res.status(404).json({
                success: false,
                message: "Template not found"
            });
        }

        /* ───────── BUILD NUMBERS FROM GROUP / TAG ───────── */

        let numbers = [];

        /* ===== CASE 1: Direct numbers ===== */
        /* ===== CASE 2: Group / Tag based ===== */

        let contacts = [];
        let leads = [];

        if (groupName?.length) {

            // Normalize tags
            const tagsArray = Array.isArray(groupName)
                ? groupName
                : [groupName];

            /* --- FIND CONTACTS --- */

            contacts = await Contact.find({
                createdBy: { $in: allowedUserIds },
                "tags.tag": { $in: tagsArray }
            });

            /* --- FIND LEADS --- */
            leads = await Lead.find({
                createdBy: { $in: allowedUserIds },
                "tags.tag": { $in: tagsArray }
            });

            /* --- EXTRACT NUMBERS --- */
            const extractNumbers = (records) => {
                const nums = [];

                records.forEach(r => {
                    r.phoneNumbers?.forEach(p => {
                        if (p.number) {
                            nums.push(
                                `${p.countryCode || ""}${p.number}`
                            );
                        }
                    });
                });

                return nums;
            };
        }

        console.log(`[campaign] found ${contacts.length} contacts, ${leads.length} leads for tags:`, groupName);

        let recipients = [
            ...extractNumbersWithNames(contacts, "contact"),
            ...extractNumbersWithNames(leads, "lead")
        ];

        console.log(`[campaign] recipients before dedup: ${recipients.length}`, recipients.map(r => r.number));

        // Add Excel-uploaded numbers (already parsed by frontend)
        if (Array.isArray(excelNumbers) && excelNumbers.length) {
            excelNumbers.forEach(row => {
                const raw = String(row.number || "").replace(/[^0-9]/g, "");
                if (!raw) return;
                const nameParts = (row.name || "").trim().split(" ");
                const reserved = new Set(["name", "number"]);
                const extraFields = {};
                Object.keys(row).forEach(k => {
                    if (!reserved.has(k)) extraFields[k] = String(row[k] || "").trim();
                });
                recipients.push({
                    number: raw,
                    name: row.name || raw,
                    firstName: nameParts[0] || "",
                    lastName: nameParts.slice(1).join(" ") || "",
                    company: row.company || row.company_name || "",
                    extraFields,
                });
            });
        }

        /* ===== REMOVE DUPLICATES by number ===== */
        const seen = new Set();
        recipients = recipients.filter(r => {
            if (seen.has(r.number)) return false;
            seen.add(r.number);
            return true;
        });

        /* ===== FINAL VALIDATION ===== */
        if (!recipients.length) {
            return res.status(400).json({
                success: false,
                message: "No phone numbers found for provided input"
            });
        }

        const campaignId = new mongoose.Types.ObjectId();

        const campaignData = {
            campaignId,
            campaignName,
            templateId: template._id,
            templateName: template.name,
            status: schedule ? "scheduled" : "completed",
            templateLanguage: template.language,
            groups: groupName,
            numbers: recipients,
            total: recipients.length,
            messageRefs: [],
            failedRefs: [],
            scheduledAt: schedule ? new Date(schedule) : null,
        };

        /* ───────── BUILD COMPONENTS ───────── */
        const components = [];

        /* ===== HEADER ===== */
        const header = template.components.find(c => c.type === "HEADER");

        if (header) {
            const hasVars = /{{.*?}}/.test(header.text || "");

            if (header.format === "TEXT" && hasVars && params.header) {
                components.push({
                    type: "header",
                    parameters: [{ type: "text", text: params.header }]
                });
            }

            if (header.format === "IMAGE" && header.media?.s3Url) {
                components.push({
                    type: "header",
                    parameters: [{
                        type: "image",
                        image: { link: header.media.s3Url }
                    }]
                });
            }

            if (header.format === "VIDEO" && header.media?.s3Url) {
                components.push({
                    type: "header",
                    parameters: [{
                        type: "video",
                        video: { link: header.media.s3Url }
                    }]
                });
            }

            if (header.format === "DOCUMENT" && header.media?.s3Url) {
                components.push({
                    type: "header",
                    parameters: [{
                        type: "document",
                        document: {
                            link: header.media.s3Url,
                            filename: header.media.fileName || "file"
                        }
                    }]
                });
            }
        }

        /* ===== BODY ===== */
        const body = template.components.find(c => c.type === "BODY");

        if (body) {
            const hasVars = /{{.*?}}/.test(body.text || "");

            if (hasVars) {

                // Named params
                if (template.parameter_format?.toUpperCase() === "NAMED") {

                    const namedExamples =
                        body.example?.body_text_named_params || [];

                    components.push({
                        type: "body",
                        parameters: namedExamples.map((ex, i) => ({
                            type: "text",
                            parameter_name: ex.param_name,
                            text: params.body?.[i] || ""
                        }))
                    });
                }

                // Positional params
                else {
                    components.push({
                        type: "body",
                        parameters: (params.body || []).map(t => ({
                            type: "text",
                            text: t
                        }))
                    });
                }
            }
        }

        /* ===== BUTTONS ===== */
        const buttons = template.components.find(c => c.type === "BUTTONS");

        if (buttons?.buttons?.length) {
            buttons.buttons.forEach((btn, index) => {

                // QUICK REPLY
                if (btn.type === "QUICK_REPLY") {
                    components.push({
                        type: "button",
                        sub_type: "quick_reply",
                        index,
                        parameters: [{
                            type: "payload",
                            payload: btn.text
                        }]
                    });
                }

                // URL
                if (btn.type === "URL") {
                    const hasVars = /{{.*?}}/.test(btn.url || "");

                    if (hasVars && params.buttons?.[index]) {
                        components.push({
                            type: "button",
                            sub_type: "url",
                            index,
                            parameters: [{
                                type: "text",
                                text: params.buttons[index]
                            }]
                        });
                    }
                }

                // COPY CODE
                if (btn.type === "COPY_CODE") {
                    const code = params.buttons?.[index] || btn.example;

                    if (code) {
                        components.push({
                            type: "button",
                            sub_type: "copy_code",
                            index,
                            parameters: [{
                                type: "coupon_code",
                                coupon_code: code
                            }]
                        });
                    }
                }

                // PHONE NUMBER
                if (btn.type === "PHONE_NUMBER") {
                    components.push({
                        type: "button",
                        sub_type: "voice_call",
                        index
                    });
                }

                // FLOW
                if (btn.type === "FLOW") {
                    const flowParam = params.buttons?.[index];
                    if (flowParam) {
                        components.push({
                            type: "button",
                            sub_type: "flow",
                            index,
                            parameters: [flowParam]
                        });
                    }
                }
            });
        }

        /* ───────── SCHEDULE MODE ───────── */

        /* ───────── SCHEDULE MODE ───────── */
        if (schedule) {

            const now = new Date();
            const scheduleDate = new Date(schedule);
            console.log("now", now);
            console.log("scheduleDate", scheduleDate);

            if (scheduleDate <= now) {
                return res.status(400).json({
                    success: false,
                    message: "Schedule time must be in the future"
                });
            }

            // 1️⃣ Save campaign
            await User.updateOne(
                { _id: companyAdminId },
                { $push: { campaigns: campaignData } }
            );

            // 2️⃣ Remove milliseconds
            // const isoTime =
            //     schedule.replace(/\.\d{3}Z$/, "Z");

            // const isoTime = new Date(schedule).toISOString().replace(/\.\d{3}Z$/, "Z");

            // const dateObj = new Date(schedule);

            // const isoTime =
            //     dateObj.toISOString()
            //         .replace(/\.\d{3}Z$/, "Z")   // remove milliseconds
            //         .replace(/:\d{2}Z$/, "Z");   // 🔥 REMOVE SECONDS

            const dateObj = new Date(schedule);

            const isoTime =
                dateObj
                    .toISOString()
                    .replace(/\.\d{3}Z$/, ""); // ✅ remove milliseconds AND Z

            console.log("Final AWS Time:", isoTime);

            console.log("Final AWS Time:", isoTime);

            console.log("AWS FINAL EXPRESSION:", `at(${isoTime})`);

            // 3️⃣ Create AWS schedule
            await createCampaignSchedule({
                campaignId: campaignId.toString(),
                scheduleTime: isoTime,
                payload: {
                    type: "SEND_SCHEDULED_CAMPAIGN",
                    campaignId: campaignId.toString(),
                    userId: companyAdminId.toString(),
                    templateId: templateId.toString(),
                    params,
                    defaults,
                    groupName,
                    scheduledAt: new Date(schedule),
                },
            });

            return res.json({
                success: true,
                message: "Campaign scheduled successfully",
                campaignId,
                scheduledAt: isoTime,
            });
        }


        /* ───────── BULK SEND ───────── */
        const results = [];

        console.log(`[campaign] starting bulk send: ${recipients.length} recipients`, recipients.map(r => r.number));

        for (const r of recipients) {

            const toNumber = r.number;
            const senderName = r.name;

            console.log(`[campaign] processing recipient: ${toNumber} (${senderName})`);

            /* ===== RESOLVE DYNAMIC PARAMS ===== */
            const resolvedParams = resolveDynamicParams(params, r, defaults);

            console.log(`[campaign] resolved params for ${toNumber}:`, JSON.stringify(resolvedParams));

            /* ===== VALIDATE RESOLVED PARAMS ===== */
            if (resolvedParams.body && resolvedParams.body.some(v => typeof v === "string" && !v.trim())) {
                const emptyError = "Contact is missing required information.";
                console.warn(`[campaign] ⚠️ skipping ${toNumber}: empty param`);
                campaignData.failedRefs.push({ chatNumber: toNumber, chatName: senderName || toNumber, error: emptyError });
                results.push({ to: toNumber, success: false, error: emptyError });
                continue;
            }

            /* ===== BUILD BODY COMPONENT ===== */
            const dynamicComponents = [...components];

            const bodyIndex = dynamicComponents.findIndex(
                c => c.type === "body"
            );

            if (bodyIndex !== -1) {

                /* ===== NAMED PARAMS ===== */
                if (template.parameter_format?.toUpperCase() === "NAMED") {

                    const namedExamples =
                        template.components
                            .find(c => c.type === "BODY")
                            ?.example?.body_text_named_params || [];

                    dynamicComponents[bodyIndex].parameters =
                        namedExamples.map((ex, i) => ({

                            type: "text",
                            parameter_name: ex.param_name, // ✅ REQUIRED
                            text: resolvedParams.body?.[i] || ""

                        }));
                }

                /* ===== POSITIONAL PARAMS ===== */
                else {

                    dynamicComponents[bodyIndex].parameters =
                        (resolvedParams.body || []).map(text => ({
                            type: "text",
                            text
                        }));
                }
            }

            const payload = {
                messaging_product: "whatsapp",
                to: toNumber,
                type: "template",
                template: {
                    name: template.name,
                    language: { code: template.language || "en_US" },
                    ...(dynamicComponents.length && {
                        components: dynamicComponents
                    })
                }
            };

            try {
                console.log(`[campaign] sending to ${toNumber}, payload:`, JSON.stringify(payload, null, 2));

                const { data } = await axios.post(
                    `https://graph.facebook.com/v19.0/${phoneNumberId}/messages`,
                    payload,
                    {
                        headers: {
                            Authorization: `Bearer ${accessToken}`,
                            "Content-Type": "application/json"
                        }
                    }
                );

                const metaId = data.messages?.[0]?.id;
                console.log(`[campaign] ✅ sent to ${toNumber}, metaId: ${metaId}`);

                campaignData.messageRefs.push({
                    metaMessageId: metaId,
                    chatNumber: toNumber,
                    chatName: senderName || toNumber
                });

                await WhatsAppMessage.create({
                    userId: companyAdminId,
                    phoneNumberId,
                    conversationId: toNumber,
                    direction: "outgoing",
                    from: phoneNumberId,
                    to: toNumber,
                    senderName,
                    messageType: "template",
                    content: {
                        template: {
                            name: template.name,
                            language: template.language,
                            components: template.components,
                            params: resolvedParams
                        }
                    },
                    metaMessageId: metaId,
                    status: "sent",
                    messageTimestamp: new Date()
                });


                const phoneNumberObj = parsePhoneNumberFromString("+" + toNumber);

                if (!phoneNumberObj) {
                    console.warn(`[campaign] could not parse phone number: ${toNumber}, skipping activity update`);
                } else {
                const countryCode = phoneNumberObj.countryCallingCode;
                const number = phoneNumberObj.nationalNumber;

                let contact = await Contact.findOne({
                    phoneNumbers: {
                        $elemMatch: {
                            countryCode: countryCode,
                            number: number,
                        },
                    },
                    createdBy: companyAdminId,
                });

                let lead = null;

                if (!contact) {
                    lead = await Lead.findOne({
                        phoneNumbers: {
                            $elemMatch: {
                                countryCode: countryCode,
                                number: number,
                            },
                        },
                        createdBy: companyAdminId,
                    });
                }

                const activityData = {
                    action: "Template message sent",
                    type: "whatsapp",
                    title: "WhatsApp Message",
                    description: `Whatsapp Template Message sent`,
                    timestamp: new Date(),
                };

                if (contact) {
                    contact.activities.push(activityData);
                    await contact.save();
                }
                else if (lead) {
                    lead.activities.push(activityData);
                    await lead.save();
                }
                } // end phoneNumberObj else

                results.push({
                    to: toNumber,
                    success: true,
                    messageId: metaId
                });

            } catch (err) {
                const metaErr = err.response?.data?.error;
                const errMsg = metaErr?.error_data?.details
                    ? metaErr.error_data.details
                    : metaErr?.message
                        ? metaErr.message.replace(/^\(#\d+\)\s*/, "")
                        : err.message || "Failed to send message";
                console.error(`[campaign] ❌ failed for ${r.number}:`, errMsg);
                console.error(`[campaign] ❌ full error for ${r.number}:`, JSON.stringify(err.response?.data || err.message, null, 2));
                campaignData.failedRefs.push({ chatNumber: toNumber, chatName: senderName || toNumber, error: errMsg });
                results.push({
                    to: toNumber,
                    success: false,
                    error: errMsg
                });
            }
        }

        console.log(`[campaign] done. sent: ${results.filter(r => r.success).length}, failed: ${results.filter(r => !r.success).length}`);

        await User.updateOne(
            { _id: companyAdminId },
            {
                $push: {
                    campaigns: campaignData,
                },
            }
        );

        /* ───────── RESPONSE ───────── */
        return res.json({
            success: true,
            total: recipients.length,
            sent: results.filter(r => r.success).length,
            failed: results.filter(r => !r.success).length,
            results
        });

    } catch (error) {
        console.error("[campaign] FATAL outer error:", error.response?.data || error.message, error.stack);
        return res.status(500).json({
            success: false,
            error: error.response?.data || error.message
        });
    }
};

/*
GET /api/campaigns
Campaign List (from User.campaigns)
*/
exports.getAllCampaigns = async (req, res) => {
    try {
        const userId = req.user._id;

        /* 📥 Request Params */
        const { page = 1, limit = 10, search = "" } = req.body;

        const pageNumber = parseInt(page) || 1;
        const limitNumber = parseInt(limit) || 10;
        const skip = (pageNumber - 1) * limitNumber;

        /* 1️⃣ Get User */
        const user = await User.findById(userId).lean();

        let companyAdminDetails;

        let companyAdminId;

        if (user.role == "user") {
            companyAdminId = user.createdByWhichCompanyAdmin;

            companyAdminDetails = await User.findById(companyAdminId);
        } else if (user.role == "companyAdmin") {
            companyAdminDetails = user;
        }

        companyAdminId = companyAdminDetails._id;

        if (!companyAdminDetails?.whatsappWaba) {
            return res.status(400).json({
                success: false,
                message: "WABA not connected"
            });
        }


        if (!user) {
            return res.status(404).json({
                success: false,
                message: "User not found",
            });
        }

        let campaigns = companyAdminDetails.campaigns || [];

        /* 🔹 TOTAL COUNT (before search) */
        const fullCount = campaigns.length;

        /* 🔍 SEARCH FILTER */
        if (search) {
            const searchLower = search.toLowerCase();

            campaigns = campaigns.filter(c =>
                (c.campaignName || "")
                    .toLowerCase()
                    .includes(searchLower) ||
                (c.templateName || "")
                    .toLowerCase()
                    .includes(searchLower)
            );
        }

        /* 🔹 COUNT AFTER SEARCH */
        const filteredCount = campaigns.length;

        /* =======================================================
           ✅ SORT LATEST FIRST (TIME-WISE PROPER ORDER)
           Handles null / string / missing dates safely
        ======================================================= */
        campaigns.sort((a, b) => {

            const dateA = a.createdAt
                ? new Date(a.createdAt).getTime()
                : 0;

            const dateB = b.createdAt
                ? new Date(b.createdAt).getTime()
                : 0;

            return dateB - dateA; // Latest first
        });

        /* =======================================================
           ✅ PAGINATION AFTER SORT
        ======================================================= */
        const paginatedCampaigns =
            campaigns.slice(skip, skip + limitNumber);

        const results = [];

        /* =======================================================
           2️⃣ LOOP CAMPAIGNS
        ======================================================= */
        for (const camp of paginatedCampaigns) {

            const messageIds =
                camp.messageRefs?.map(m => m.metaMessageId) || [];

            /* 3️⃣ FETCH MESSAGE STATUS */
            const messages = await WhatsAppMessage.find({
                metaMessageId: { $in: messageIds },
            }).lean();

            const total = camp.numbers?.length || camp.total || messageIds.length;

            /* 📊 STATUS COUNTS */
            let delivered = 0;
            let read = 0;

            messages.forEach(m => {

                if (
                    m.status === "delivered" ||
                    m.status === "read"
                ) {
                    delivered++;
                }

                if (m.status === "read") {
                    read++;
                }
            });

            /* 📈 RATES */
            const deliveryRate = total
                ? ((delivered / total) * 100).toFixed(0)
                : 0;

            const readRate = total
                ? ((read / total) * 100).toFixed(0)
                : 0;

            /* 📦 PUSH RESULT */
            results.push({
                campaignId: camp.campaignId,
                campaignName: camp.campaignName,
                templateName: camp.templateName,
                templateId: camp.templateId,
                status: camp.status || "unknown",
                totalMessages: total,
                deliveryRate: `${deliveryRate}%`,
                readRate: `${readRate}%`,
                scheduledAt: camp.scheduledAt,
                sentAt: camp.sentAt,
                createdAt: camp.createdAt,
            });
        }

        /* =======================================================
           ✅ FINAL RESPONSE
        ======================================================= */
        return res.json({
            status: "success",
            message: "Campaigns retrieved successfully",
            /* Counts */
            count: fullCount,     // before search
            filteredCampaigns: filteredCount, // after search

            /* Pagination */
            totalPages: Math.ceil(
                filteredCount / limitNumber
            ),
            currentPage: pageNumber,
            limit: limitNumber,

            /* Data */
            campaigns: results,
        });

    } catch (error) {
        return res.status(500).json({
            success: false,
            message: error.message,
        });
    }
};

/*
GET /api/campaigns/:campaignId
Campaign Details
*/
exports.getCampaignDetails = async (req, res) => {
    try {
        const userId = req.user._id;
        const { campaignId } = req.body;

        let companyAdminDetails;

        let companyAdminId;

        const user = await User.findById(userId).lean();

        if (user.role == "user") {
            companyAdminId = user.createdByWhichCompanyAdmin;

            companyAdminDetails = await User.findById(companyAdminId);
        } else if (user.role == "companyAdmin") {
            companyAdminDetails = user;
        }

        companyAdminId = companyAdminDetails._id;

        if (!companyAdminDetails?.whatsappWaba) {
            return res.status(400).json({
                success: false,
                message: "WABA not connected"
            });
        }


        /* 1️⃣ Find Campaign */
        companyAdminDetails = await User.findOne(
            {
                _id: companyAdminId,
                "campaigns.campaignId": campaignId,
            },
            {
                "campaigns.$": 1,
            }
        ).lean();

        if (!companyAdminDetails || !companyAdminDetails.campaigns.length) {
            return res.status(404).json({
                success: false,
                message: "Campaign not found",
            });
        }

        const campaign = companyAdminDetails.campaigns[0];

        /* 2️⃣ Get Message IDs */
        const messageIds = campaign.messageRefs.map(
            m => m.metaMessageId
        );

        /* 3️⃣ Fetch Messages */
        const messages = await WhatsAppMessage.find({
            metaMessageId: { $in: messageIds },
        })
            .sort({ createdAt: -1 })
            .lean();

        /* 4️⃣ Counts */
        const total = campaign.numbers?.length || messageIds.length;

        let sent = 0;
        let delivered = 0;
        let read = 0;
        let failed = campaign.failedRefs?.length || 0;

        messages.forEach(m => {
            if (m.status === "failed") {
                failed++;
                return;
            }
            sent++;
            if (m.status === "delivered" || m.status === "read") delivered++;
            if (m.status === "read") read++;
        });

        /* 5️⃣ Format List — successful sends */
        const successList = campaign.messageRefs.map(ref => {
            const msg = messages.find(
                m => m.metaMessageId === ref.metaMessageId
            );
            return {
                metaMessageId: ref.metaMessageId,
                chatNumber: ref.chatNumber,
                status: msg?.status || "sent",
                chatName: msg?.senderName || ref.chatName || ref.chatNumber,
                sentAt: msg?.messageSentTimestamp || null,
                deliveredAt: msg?.messageDeliveredTimestamp || null,
                readAt: msg?.messageReadTimestamp || null,
                failedAt: msg?.messageFailedTimestamp || null,
                error: msg?.status === "failed"
                    ? (msg?.error?.message || "Message delivery failed")
                    : null,
            };
        });

        /* 5b️⃣ Failed sends */
        const failedList = (campaign.failedRefs || []).map(ref => ({
            metaMessageId: null,
            chatNumber: ref.chatNumber,
            status: "failed",
            chatName: ref.chatName || ref.chatNumber,
            error: ref.error || "Send failed",
            sentAt: null,
            deliveredAt: null,
            readAt: null,
            failedAt: null,
        }));

        const list = [...successList, ...failedList];

        /* 6️⃣ Response */
        return res.json({
            success: true,

            campaign: {
                campaignId: campaign.campaignId,
                campaignName: campaign.campaignName,
                templateName: campaign.templateName,
                templateId: campaign.templateId,
                createdAt: campaign.createdAt,
                scheduledAt: campaign.scheduledAt,
            },

            stats: {
                total,
                sent,
                delivered,
                read,
                failed,
            },

            messages: list,
        });

    } catch (error) {
        res.status(500).json({
            success: false,
            message: error.message,
        });
    }
};

exports.deleteCampaign = async (req, res) => {
    try {
        const userId = req.user._id;
        const { campaignId } = req.body;

        const result = await User.updateOne(
            { _id: userId },
            { $pull: { campaigns: { campaignId } } }
        );

        if (result.modifiedCount === 0) {
            return res.status(404).json({
                success: false,
                message: "Campaign not found or already deleted",
            });
        }

        return res.json({
            status: "success",
            message: "Campaign deleted successfully",
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: error.message,
        });
    }
};


exports.getWhatsappConversations = async (req, res) => {
    try {
        const userId = req.user._id;
        const type = req.body.type || "history";
        const page = parseInt(req.body.page) || 1;
        const limit = parseInt(req.body.limit) || 10;
        const search = req.body.search || "";
        const readFilter = req.body.readFilter || "all"; // "all" | "unread" | "read"
        const dateFrom = req.body.dateFrom ? new Date(req.body.dateFrom) : null;
        const dateTo = req.body.dateTo ? new Date(req.body.dateTo) : null;

        const skip = (page - 1) * limit;

        const user = await User.findById(userId);
        let companyAdminId;

        if (user.role === "user") {
            companyAdminId = user.createdByWhichCompanyAdmin;
        } else if (user.role === "companyAdmin") {
            companyAdminId = user._id;
        } else {
            companyAdminId = user._id; // fallback
        }

        const companyAdminObjectId = new mongoose.Types.ObjectId(companyAdminId);

        let ownerIds;
        if (user.role === "superadmin") {
            // Superadmin: include ALL company admins + ALL agents so contacts/leads
            // created by any company are found during name lookup.
            // Company admin path below is completely unchanged.
            const allCompanyAdmins = await User.find({ role: "companyAdmin" }, { _id: 1 });
            const allAgents        = await User.find({ role: "user" },         { _id: 1 });
            ownerIds = [
                companyAdminObjectId,
                ...allCompanyAdmins.map(u => u._id),
                ...allAgents.map(u => u._id),
            ];
        } else {
            // Original logic — untouched for companyAdmin and agent roles
            const agentUsers = await User.find(
                { createdByWhichCompanyAdmin: companyAdminId, role: "user" },
                { _id: 1 }
            );
            ownerIds = [companyAdminObjectId, ...agentUsers.map(a => a._id)];
        }

        const now = new Date();
        const before24Hours = new Date(now.getTime() - 24 * 60 * 60 * 1000);

        // Pre-compute unread chat numbers using lastReadAt + real message count
        let readFilterFromNumbers = null;
        if (readFilter !== "all") {
            const userChatsDoc = await User.findById(companyAdminId).select("whatsappWaba.chats");
            const allChats = userChatsDoc?.whatsappWaba?.chats || [];

            if (allChats.length === 0) {
                readFilterFromNumbers = [];
            } else {
                // Count incoming messages after lastReadAt per chat
                const orConditions = allChats.map((c) => ({
                    from: c.chatNumber,
                    messageTimestamp: { $gt: c.lastReadAt || new Date(0) },
                }));

                const unreadAgg = await WhatsAppMessage.aggregate([
                    { $match: { userId: companyAdminObjectId, direction: "incoming", $or: orConditions } },
                    { $group: { _id: "$from", count: { $sum: 1 } } },
                ]);

                const unreadSet = new Set(unreadAgg.map((u) => u._id));

                readFilterFromNumbers = allChats
                    .map((c) => c.chatNumber)
                    .filter((num) => readFilter === "unread" ? unreadSet.has(num) : !unreadSet.has(num));
            }
        }

        // For superadmin: match by phoneNumberId so history is visible regardless of
        // which userId (company admin vs superadmin) originally saved the messages.
        const superadminPhoneNumberId = user.role === "superadmin" ? user.whatsappWaba?.phoneNumberId : null;
        const firstMatchStage = superadminPhoneNumberId
            ? { $match: { phoneNumberId: superadminPhoneNumberId } }
            : { $match: { userId: companyAdminObjectId } };

        const aggregationPipeline = [
            firstMatchStage,
            {
                $addFields: {
                    sortTime: {
                        $ifNull: [
                            "$messageTimestamp",
                            { $ifNull: ["$messageSentTimestamp", "$createdAt"] }
                        ]
                    },
                    normalizedConvNumber: {
                        $arrayElemAt: [{ $split: ["$conversationId", "@"] }, 0]
                    }
                }
            },
            { $sort: { sortTime: 1 } },
            {
                $group: {
                    _id: "$normalizedConvNumber",
                    from: { $first: "$normalizedConvNumber" },
                    originalName: {
                        $max: {
                            $cond: [
                                {
                                    $and: [
                                        { $eq: ["$direction", "incoming"] },
                                        { $ne: ["$originalName", null] },
                                        { $ne: ["$originalName", ""] }
                                    ]
                                },
                                "$originalName",
                                null
                            ]
                        }
                    },
                    templateMessagesCount: {
                        $sum: {
                            $cond: [
                                { $and: [{ $eq: ["$direction", "outgoing"] }, { $eq: ["$messageType", "template"] }] },
                                1, 0
                            ]
                        }
                    },
                    sessionMessagesCount: { $sum: 1 },
                    firstIncomingMessageArray: {
                        $push: {
                            $cond: [
                                { $eq: ["$direction", "incoming"] },
                                { $ifNull: ["$content.text", { $concat: ["[", "$messageType", "]"] }] },
                                "$$REMOVE"
                            ]
                        }
                    },
                    lastMessageTime: { $max: "$sortTime" },
                    lastMessage: { $last: "$$ROOT" },
                    lastIncomingTime: {
                        $max: {
                            $cond: [{ $eq: ["$direction", "incoming"] }, "$sortTime", null]
                        }
                    },
                }
            },
            {
                $lookup: {
                    from: "contacts",
                    let: { convNumber: "$_id" },
                    pipeline: [
                        {
                            $match: {
                                $expr: {
                                    $and: [
                                        { $in: ["$createdBy", ownerIds] },
                                        {
                                            $in: [
                                                "$$convNumber",
                                                {
                                                    $map: {
                                                        input: "$phoneNumbers",
                                                        as: "p",
                                                        in: {
                                                            $replaceAll: {
                                                                input: { $concat: [{ $ifNull: ["$$p.countryCode", ""] }, { $ifNull: ["$$p.number", ""] }] },
                                                                find: "+", replacement: ""
                                                            }
                                                        }
                                                    }
                                                }
                                            ]
                                        }
                                    ]
                                }
                            }
                        },
                        { $project: { firstname: 1, lastname: 1, company: 1 } }
                    ],
                    as: "contactData"
                }
            },
            {
                $lookup: {
                    from: "leads",
                    let: { convNumber: "$_id" },
                    pipeline: [
                        {
                            $match: {
                                $expr: {
                                    $and: [
                                        { $in: ["$createdBy", ownerIds] },
                                        {
                                            $in: [
                                                "$$convNumber",
                                                {
                                                    $map: {
                                                        input: "$phoneNumbers",
                                                        as: "p",
                                                        in: {
                                                            $replaceAll: {
                                                                input: { $concat: [{ $ifNull: ["$$p.countryCode", ""] }, { $ifNull: ["$$p.number", ""] }] },
                                                                find: "+", replacement: ""
                                                            }
                                                        }
                                                    }
                                                }
                                            ]
                                        }
                                    ]
                                }
                            }
                        },
                        { $project: { firstname: 1, lastname: 1, company: 1 } }
                    ],
                    as: "leadData"
                }
            },
            {
                $lookup: {
                    from: "users",
                    let: { convNumber: "$_id" },
                    pipeline: [
                        {
                            $match: {
                                $expr: {
                                    $and: [
                                        { $in: ["$_id", ownerIds] },
                                        {
                                            $in: [
                                                "$$convNumber",
                                                {
                                                    $map: {
                                                        input: { $ifNull: ["$phonenumbers", []] },
                                                        as: "p",
                                                        in: {
                                                            $replaceAll: {
                                                                input: { $concat: [{ $ifNull: ["$$p.countryCode", ""] }, { $ifNull: ["$$p.number", ""] }] },
                                                                find: "+", replacement: ""
                                                            }
                                                        }
                                                    }
                                                }
                                            ]
                                        }
                                    ]
                                }
                            }
                        },
                        { $project: { firstname: 1, lastname: 1 } },
                        { $limit: 1 }
                    ],
                    as: "userData"
                }
            },
            {
                $addFields: {
                    chatName: {
                        $let: {
                            vars: {
                                contact: { $arrayElemAt: ["$contactData", 0] },
                                lead: { $arrayElemAt: ["$leadData", 0] }
                            },
                            in: {
                                $let: {
                                    vars: {
                                        contactName: {
                                            $trim: {
                                                input: {
                                                    $concat: [
                                                        { $ifNull: ["$$contact.firstname", ""] },
                                                        " ",
                                                        { $ifNull: ["$$contact.lastname", ""] }
                                                    ]
                                                }
                                            }
                                        },
                                        leadName: {
                                            $trim: {
                                                input: {
                                                    $concat: [
                                                        { $ifNull: ["$$lead.firstname", ""] },
                                                        " ",
                                                        { $ifNull: ["$$lead.lastname", ""] }
                                                    ]
                                                }
                                            }
                                        }
                                    },
                                    in: {
                                        $switch: {
                                            branches: [
                                                { case: { $and: [{ $ne: ["$$contactName", null] }, { $ne: ["$$contactName", ""] }] }, then: "$$contactName" },
                                                { case: { $and: [{ $ne: ["$$leadName", null] }, { $ne: ["$$leadName", ""] }] }, then: "$$leadName" },
                                                {
                                                    case: {
                                                        $and: [
                                                            { $gt: [{ $size: "$userData" }, 0] },
                                                            { $ne: [{ $trim: { input: { $concat: [{ $ifNull: [{ $arrayElemAt: ["$userData.firstname", 0] }, ""] }, " ", { $ifNull: [{ $arrayElemAt: ["$userData.lastname", 0] }, ""] }] } } }, ""] }
                                                        ]
                                                    },
                                                    then: { $trim: { input: { $concat: [{ $ifNull: [{ $arrayElemAt: ["$userData.firstname", 0] }, ""] }, " ", { $ifNull: [{ $arrayElemAt: ["$userData.lastname", 0] }, ""] }] } } }
                                                },
                                                { case: { $and: [{ $ne: ["$originalName", null] }, { $ne: ["$originalName", ""] }] }, then: "$originalName" }
                                            ],
                                            default: "$from"
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            },
            {
                $addFields: {
                    chatCompany: {
                        $let: {
                            vars: {
                                contact: { $arrayElemAt: ["$contactData", 0] },
                                lead: { $arrayElemAt: ["$leadData", 0] }
                            },
                            in: {
                                $cond: [
                                    { $and: [{ $ne: [{ $arrayElemAt: ["$contactData", 0] }, null] }, { $ne: [{ $ifNull: [{ $arrayElemAt: ["$contactData.company", 0] }, ""] }, ""] }] },
                                    { $arrayElemAt: ["$contactData.company", 0] },
                                    {
                                        $cond: [
                                            { $and: [{ $ne: [{ $arrayElemAt: ["$leadData", 0] }, null] }, { $ne: [{ $ifNull: [{ $arrayElemAt: ["$leadData.company", 0] }, ""] }, ""] }] },
                                            { $arrayElemAt: ["$leadData.company", 0] },
                                            null
                                        ]
                                    }
                                ]
                            }
                        }
                    }
                }
            },
            {
                $addFields: {
                    lastMessageType: "$lastMessage.messageType",

                    lastMessage: {
                        $switch: {
                            branches: [

                                {
                                    case: { $eq: ["$lastMessage.messageType", "text"] },
                                    then: "$lastMessage.content.text"
                                },

                                {
                                    case: { $eq: ["$lastMessage.messageType", "image"] },
                                    then: "📷 Photo"
                                },

                                {
                                    case: { $eq: ["$lastMessage.messageType", "video"] },
                                    then: "🎥 Video"
                                },

                                {
                                    case: {
                                        $in: ["$lastMessage.messageType", ["audio", "voice"]]
                                    },
                                    then: "🎤 Voice message"
                                },

                                {
                                    case: { $eq: ["$lastMessage.messageType", "document"] },
                                    then: "📎 Document"
                                },

                                {
                                    case: { $eq: ["$lastMessage.messageType", "location"] },
                                    then: "📍 Location"
                                },

                                {
                                    case: { $eq: ["$lastMessage.messageType", "contacts"] },
                                    then: "👤 Contact"
                                },

                                {
                                    case: { $eq: ["$lastMessage.messageType", "template"] },
                                    then: {
                                        $ifNull: [
                                            "$lastMessage.content.template.resolved.body",
                                            "Template message"
                                        ]
                                    }
                                }

                            ],
                            default: "New message"
                        }
                    }
                }
            },
            {
                $match: {
                    $and: [
                        search ? {
                            $or: [
                                { chatName: { $regex: search, $options: "i" } },
                                { from: { $regex: search, $options: "i" } }
                            ]
                        } : {},
                        type === "chats"
                            ? { lastIncomingTime: { $gte: before24Hours } }
                            : type === "history"
                                ? {
                                    $or: [
                                        { lastIncomingTime: { $lt: before24Hours } },
                                        { lastIncomingTime: null }
                                    ]
                                }
                                : {},
                        dateFrom && dateTo
                            ? { lastMessageTime: { $gte: dateFrom, $lte: dateTo } }
                            : {},
                        readFilterFromNumbers !== null
                            ? { from: { $in: readFilterFromNumbers } }
                            : {},
                    ]
                }
            },
            { $sort: { lastMessageTime: -1 } },
            {
                $facet: {
                    metadata: [{ $count: "total" }],
                    data: [
                        { $skip: skip },
                        { $limit: limit },
                        {
                            $project: {
                                _id: 0,
                                from: 1,
                                originalName: 1,
                                chatName: 1,
                                chatCompany: 1,
                                lastMessageTime: 1,
                                lastIncomingTime: 1,
                                lastMessage: 1,
                                lastMessageType: 1,
                                templateMessages: "$templateMessagesCount",
                                sessionMessages: "$sessionMessagesCount",
                                firstUserMessage: { $arrayElemAt: ["$firstIncomingMessageArray", 0] },
                                isWabaChat: { $cond: [{ $gte: ["$lastIncomingTime", before24Hours] }, true, false] },
                                userActiveStatus: {
                                    $let: {
                                        vars: { diffMs: { $subtract: [new Date(), "$lastIncomingTime"] } },
                                        in: {
                                            $switch: {
                                                branches: [
                                                    {
                                                        case: { $lt: [{ $divide: ["$$diffMs", 60000] }, 60] },
                                                        then: { $concat: [{ $toString: { $floor: { $divide: ["$$diffMs", 60000] } } }, " min ago"] }
                                                    },
                                                    {
                                                        case: { $lt: [{ $divide: ["$$diffMs", 3600000] }, 24] },
                                                        then: { $concat: [{ $toString: { $floor: { $divide: ["$$diffMs", 3600000] } } }, " hr ago"] }
                                                    }
                                                ],
                                                default: { $concat: [{ $toString: { $floor: { $divide: ["$$diffMs", 86400000] } } }, " day ago"] }
                                            }
                                        }
                                    }
                                },
                                lastActiveConversation: "$lastIncomingTime",
                            }
                        }
                    ]
                }
            }
        ];

        const result = await WhatsAppMessage.aggregate(aggregationPipeline);
        const conversations = result[0].data;
        const totalCount = result[0].metadata[0]?.total || 0;

        /* -------------------------------------------------- */
        /* STEP (superadmin only): fill missing names via     */
        /* telephone field — phonenumbers[] lookup above      */
        /* misses users who never completed OTP verification  */
        /* -------------------------------------------------- */
        if (user.role === "superadmin") {
            const missingNames = conversations.filter(
                c => !c.chatName || c.chatName === c.from
            );
            if (missingNames.length > 0) {
                const digits = missingNames.map(c => c.from.replace(/\D/g, ""));
                const usersWithTelephone = await User.find(
                    { telephone: { $in: digits } },
                    { firstname: 1, lastname: 1, telephone: 1 }
                ).lean();
                const telMap = {};
                usersWithTelephone.forEach(u => {
                    if (u.telephone) {
                        const d = u.telephone.replace(/\D/g, "");
                        const name = `${u.firstname || ""} ${u.lastname || ""}`.trim();
                        if (name) telMap[d] = name;
                    }
                });
                conversations.forEach(c => {
                    if ((!c.chatName || c.chatName === c.from) && telMap[c.from.replace(/\D/g, "")]) {
                        c.chatName = telMap[c.from.replace(/\D/g, "")];
                    }
                });
            }
        }

        /* -------------------------------------------------- */
        /* STEP: Compute real unreadCount per conversation    */
        /* -------------------------------------------------- */
        const userForUnread = await User.findById(companyAdminId).select("whatsappWaba.chats");
        const chatReadMap = {};
        (userForUnread?.whatsappWaba?.chats || []).forEach((c) => {
            chatReadMap[c.chatNumber] = c.lastReadAt || new Date(0);
        });

        if (conversations.length > 0) {
            const pageOrConditions = conversations.map((c) => ({
                from: c.from,
                messageTimestamp: { $gt: chatReadMap[c.from] || new Date(0) },
            }));

            const pageUnreadAgg = await WhatsAppMessage.aggregate([
                { $match: { userId: companyAdminObjectId, direction: "incoming", $or: pageOrConditions } },
                { $group: { _id: "$from", count: { $sum: 1 } } },
            ]);

            const pageUnreadMap = {};
            pageUnreadAgg.forEach((u) => { pageUnreadMap[u._id] = u.count; });
            conversations.forEach((c) => { c.unreadCount = pageUnreadMap[c.from] || 0; });
        }

        /* -------------------------------------------------- */
        /* STEP 🔥 Sync isWabaChat with Contact & Lead        */
        /* -------------------------------------------------- */

        const foundUser = await User.findById(companyAdminId).select("whatsappWaba.chats");

        if (foundUser && foundUser.whatsappWaba) {
            const chats = foundUser.whatsappWaba.chats || [];
            const activeNumbers = [];
            const inactiveNumbers = [];

            chats.forEach(chat => {
                const lastIncoming = chat.lastIncomingTime;
                if (lastIncoming && new Date(lastIncoming) >= before24Hours) {
                    activeNumbers.push(chat.chatNumber);
                } else {
                    inactiveNumbers.push(chat.chatNumber);
                }
            });

            const updateCRM = async (Model, numbers, isWaba) => {
                if (numbers.length === 0) return;
                await Model.updateMany(
                    {
                        createdBy: { $in: ownerIds },
                        $expr: {
                            $gt: [
                                {
                                    $size: {
                                        $filter: {
                                            input: "$phoneNumbers",
                                            as: "p",
                                            cond: {
                                                $in: [
                                                    {
                                                        $replaceAll: {
                                                            input: { $concat: [{ $ifNull: ["$$p.countryCode", ""] }, { $ifNull: ["$$p.number", ""] }] },
                                                            find: "+", replacement: ""
                                                        }
                                                    },
                                                    numbers
                                                ]
                                            }
                                        }
                                    }
                                },
                                0
                            ]
                        }
                    },
                    { $set: { isWabaChat: isWaba } }
                );
            };

            await updateCRM(Contact, inactiveNumbers, false);
            await updateCRM(Contact, activeNumbers, true);
            await updateCRM(Lead, inactiveNumbers, false);
            await updateCRM(Lead, activeNumbers, true);
        }

        res.json({
            status: "success",
            message: "chats received",
            data: conversations,
            totalCount
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: "Failed to fetch conversations",
        });
    }
};

/** STEP 8: Get WhatsApp Messages for a Chat
 */
exports.getWhatsappMessages = async (req, res) => {
    try {
        const userId = req.user._id;
        const { chatNumber } = req.body;
        let messagePage = parseInt(req.body.messagePage);
        const limit = parseInt(req.body.messagePageLimit) || 15; // default 15 for better chat feel
        const search = req.body.messageSearch || "";

        if (!chatNumber) {
            return res.status(400).json({
                success: false,
                message: "chatNumber is required"
            });
        }

        const user = await User.findById(userId);
        let companyAdminId;

        if (user.role === "user") {
            companyAdminId = user.createdByWhichCompanyAdmin;
        } else if (user.role === "companyAdmin") {
            companyAdminId = user._id;
        } else {
            companyAdminId = user._id;
        }

        const companyAdminObjectId = new mongoose.Types.ObjectId(companyAdminId);

        // For superadmin: filter by phoneNumberId so messages from any previous owner are included.
        const superadminPhoneNumberId = user.role === "superadmin" ? user.whatsappWaba?.phoneNumberId : null;

        // Match messages for this chat within the company's scope
        // We look for chatNumber within conversationId, from, or to fields
        const conversationFilter = superadminPhoneNumberId
            ? {
                phoneNumberId: superadminPhoneNumberId,
                $or: [
                    { conversationId: { $regex: chatNumber } },
                    { from: { $regex: chatNumber } },
                    { to: { $regex: chatNumber } }
                ]
            }
            : {
                userId: companyAdminObjectId,
                $or: [
                    { conversationId: { $regex: chatNumber } },
                    { from: { $regex: chatNumber } },
                    { to: { $regex: chatNumber } }
                ]
            };

        const searchFilter = search ? {
            $or: [
                { "content.text": { $regex: search, $options: "i" } },
                { "content.caption": { $regex: search, $options: "i" } },
                { "content.fileName": { $regex: search, $options: "i" } },
                { "content.address": { $regex: search, $options: "i" } },
                { "content.name": { $regex: search, $options: "i" } },
                { "content.template.resolved.header": { $regex: search, $options: "i" } },
                { "content.template.resolved.body": { $regex: search, $options: "i" } }
            ]
        } : {};

        const filter = {
            ...conversationFilter,
            ...searchFilter
        };

        const totalCount = await WhatsAppMessage.countDocuments(filter);
        const totalPages = Math.ceil(totalCount / limit);

        // Accumulative (Upend) Pagination Logic:
        // Page 1 = Latest 15 messages (Page 1)
        // Page 2 = Latest 30 messages (Page 1 + Page 2)
        // Page 3 = Latest 45 messages (Page 1 + Page 2 + Page 3)
        if (!messagePage || isNaN(messagePage)) {
            messagePage = 1;
        }

        const accumulativeLimit = messagePage * limit;

        const pipeline = [
            { $match: filter },
            {
                $addFields: {
                    sortTime: {
                        $ifNull: [
                            "$messageTimestamp",
                            { $ifNull: ["$messageSentTimestamp", "$createdAt"] }
                        ]
                    }
                }
            },
            { $sort: { sortTime: -1 } }, // Newest first for slicing
            { $limit: accumulativeLimit } // Fetch all pages from 1 to current
        ];

        const messages = await WhatsAppMessage.aggregate(pipeline);

        // Reverse to return Chronological order (Oldest -> Newest) for the entire set
        const chronologicalMessages = messages.reverse();

        res.json({
            status: "success",
            message: "messages received",
            data: chronologicalMessages,
            pagination: {
                totalCount,
                totalPages,
                currentPage: messagePage,
                limit,
                hasMore: messagePage < totalPages
            }
        });

    } catch (error) {
        res.status(500).json({
            success: false,
            message: "Failed to fetch messages",
        });
    }
};

function getKeyFromS3Url(url) {
    try {
        const urlObj = new URL(url);
        return decodeURIComponent(urlObj.pathname.substring(1));
        // remove starting "/"
    } catch (err) {
        return null;
    }
}

exports.deleteChats = async (req, res) => {
    try {
        const userId = req.user._id;
        const { conversationIds } = req.body;

        // ✅ 1. Fetch messages FIRST
        const messages = await WhatsAppMessage.find({
            userId,
            conversationId: { $in: conversationIds },
        });

        let s3Urls = [];

        // ✅ 2. Extract ALL possible S3 URLs
        messages.forEach(msg => {

            // 🔹 NORMAL MEDIA (incoming/outgoing)
            if (msg.content?.mediaUrl) {
                s3Urls.push(msg.content.mediaUrl);
            }

            if (msg.content?.thumbnailUrl) {
                s3Urls.push(msg.content.thumbnailUrl);
            }

            // 🔹 YOUR CUSTOM FIELD
            if (msg.s3dataurl) {
                s3Urls.push(msg.s3dataurl);
            }

            // 🔥🔥🔥 TEMPLATE MEDIA (IMPORTANT)
            if (msg.content?.template?.components?.length) {

                msg.content.template.components.forEach(comp => {

                    // Case 1: media.s3Url (your DB structure)
                    if (comp.media?.s3Url) {
                        s3Urls.push(comp.media.s3Url);
                    }

                    // Case 2: HEADER IMAGE/VIDEO/DOCUMENT
                    if (comp.parameters?.length) {
                        comp.parameters.forEach(param => {

                            if (param.image?.link) {
                                s3Urls.push(param.image.link);
                            }

                            if (param.video?.link) {
                                s3Urls.push(param.video.link);
                            }

                            if (param.document?.link) {
                                s3Urls.push(param.document.link);
                            }

                        });
                    }

                });
            }

        });

        // ✅ 3. REMOVE DUPLICATES (VERY IMPORTANT)
        s3Urls = [...new Set(s3Urls)];

        // ✅ 4. DELETE FROM S3
        await Promise.all(
            s3Urls.map(async (url) => {
                const key = getKeyFromS3Url(url);
                if (!key) return;

                try {
                    await s3.send(
                        new DeleteObjectCommand({
                            Bucket: process.env.AWS_BUCKET_NAME_WABA,
                            Key: key,
                        })
                    );
                } catch (err) {
                    console.error("S3 delete failed:", key);
                }
            })
        );

        // ✅ 5. DELETE MONGODB DATA
        await WhatsAppMessage.deleteMany({
            userId,
            conversationId: { $in: conversationIds },
        });

        return res.json({
            success: true,
            message: "Chats + all media deleted successfully",
        });

    } catch (error) {
        console.error(error);
        return res.status(500).json({
            success: false,
            message: "Failed to delete conversations",
        });
    }
};

// exports.deleteChats = async (req, res) => {
//     try {
//         const userId = req.user._id;
//         const { conversationIds } = req.body;
//         await WhatsAppMessage.deleteMany({
//             userId,
//             conversationId: { $in: conversationIds },
//         });
//         res.json({
//             status: "success",
//             message: "Chats deleted successfully",
//         });
//     } catch (error) {
//         res.status(500).json({
//             success: false,
//             message: "Failed to delete conversations",
//         });
//     }
// };

exports.manageWabaAssignment = async (req, res) => {
    try {
        const companyAdminId = req.user._id;
        const { wabaAssigned } = req.body;

        /* ================================
           1️⃣ Validate Input
        =================================*/
        if (!wabaAssigned || !Array.isArray(wabaAssigned) || wabaAssigned.length === 0) {
            return res.status(400).json({
                success: false,
                message: "agentIds array is required",
            });
        }

        /* ================================
           2️⃣ Verify Company Admin
        =================================*/
        const companyAdmin = await User.findOne({
            _id: companyAdminId,
            role: "companyAdmin",
        });

        if (!companyAdmin) {
            return res.status(403).json({
                success: false,
                message: "Only company admin can manage WABA assignment",
            });
        }

        /* ================================
           3️⃣ Get Agent IDs List
        =================================*/
        const ids = wabaAssigned.map(a => a.agentId);

        const agents = await User.find({
            _id: { $in: ids },
            role: "user",
            createdByWhichCompanyAdmin: companyAdminId,
        });

        if (agents.length !== ids.length) {
            return res.status(400).json({
                success: false,
                message: "Some agents do not belong to this company admin",
            });
        }

        /* ================================
           4️⃣ Process Each Agent
        =================================*/
        const bulkOps = [];

        for (const item of wabaAssigned) {
            const { agentId, assigned } = item;

            if (typeof assigned !== "boolean") {
                return res.status(400).json({
                    success: false,
                    message: `Assigned flag must be true/false for agent ${agentId}`,
                });
            }

            // ASSIGN
            if (assigned === true) {
                if (!companyAdmin.whatsappWaba?.isConnected) {
                    return res.status(400).json({
                        success: false,
                        message: "Company admin has no connected WABA",
                    });
                }

                const wabaData = {
                    ...companyAdmin.whatsappWaba.toObject(),
                    chats: [],
                    isConnected: true,
                };

                bulkOps.push({
                    updateOne: {
                        filter: { _id: agentId },
                        update: { $set: { whatsappWaba: wabaData } },
                    },
                });
            }

            // UNASSIGN
            else {
                bulkOps.push({
                    updateOne: {
                        filter: { _id: agentId },
                        update: {
                            $set: {
                                whatsappWaba: {
                                    isConnected: false,
                                    wabaId: null,
                                    phoneNumberId: null,
                                    businessAccountId: null,
                                    accessToken: null,
                                    tokenExpiresAt: null,
                                    phoneNumber: null,
                                    displayName: null,
                                    qualityRating: null,
                                    messagingLimit: null,
                                    businessVerificationStatus: null,
                                    accountReviewStatus: null,
                                    status: null,
                                    profile: {},
                                    webhook: {},
                                    chats: [],
                                },
                            },
                        },
                    },
                });
            }
        }

        /* ================================
           5️⃣ Execute Bulk Update
        =================================*/
        if (bulkOps.length > 0) {
            await User.bulkWrite(bulkOps);
        }

        return res.status(200).json({
            success: true,
            message: "WABA assignment updated successfully",
        });

    } catch (error) {
        return res.status(500).json({
            success: false,
            message: "Internal server error",
        });
    }
};
// ─────────────────────────────────────────────────────────────────────────────
// Meta Embedded Signup — OAuth code exchange
// POST /api/whatsapp/embedded-signup/exchange
//
// Flow:
//  1. Exchange the short-lived authorization code for a user access token
//  2. Discover which WABA was just authorized (via /me/whatsapp_business_accounts)
//  3. List phone numbers on that WABA using the System User Token
//  4. Subscribe the WABA to our app so webhooks start flowing
//  5. Prevent the same WABA being connected to two accounts (409 path)
//  6. Save credentials — we store the System User Token (never-expiring) as the
//     ongoing access token so company admins never need to rotate it manually
// ─────────────────────────────────────────────────────────────────────────────
// Decode the base64url-encoded payload of a Meta signedRequest.
// Returns the JSON object, or null if decoding fails.
function decodeSignedRequestPayload(signedRequest) {
    try {
        if (!signedRequest) {
            console.log("[decodeSignedRequest] signedRequest is null/undefined");
            return null;
        }
        console.log(`[decodeSignedRequest] raw value (first 120 chars): ${String(signedRequest).slice(0, 120)}`);
        const parts = signedRequest.split(".");
        console.log(`[decodeSignedRequest] parts count: ${parts.length}`);
        if (parts.length !== 2) return null;
        const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
        const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
        const decoded = JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
        console.log(`[decodeSignedRequest] ✅ decoded keys: ${Object.keys(decoded).join(", ")}`);
        return decoded;
    } catch (err) {
        console.log(`[decodeSignedRequest] ❌ decode error: ${err.message}`);
        return null;
    }
}

exports.embeddedSignupExchange = async (req, res) => {

    try {
        const { code, signedRequest, wabaId: bodyWabaId, phoneNumberId: bodyPhoneNumberId } = req.body;
        const userId = req.user._id;
        console.log(`[EmbeddedSignup] ► Received — code: ${code ? "present" : "MISSING"} | signedRequest: ${signedRequest ? `present (${String(signedRequest).length} chars)` : "MISSING/null"} | bodyWabaId: ${bodyWabaId || "none"} | bodyPhoneNumberId: ${bodyPhoneNumberId || "none"} | userId: ${userId}`);

        if (!code) {
            return res.status(400).json({ status: "error", message: "Authorization code is required" });
        }

        const {
            META_APP_ID:            appId,
            META_APP_SECRET:        appSecret,
            META_SYSTEM_USER_TOKEN: systemToken,
            META_GRAPH_VERSION:     graphVersion = "v24.0",
        } = process.env;

        const GRAPH         = `https://graph.facebook.com/${graphVersion}`;
        const appAccessToken = `${appId}|${appSecret}`;

        // ── Step 1: Get waba_id + phone_number_id ─────────────────────────────
        // sessionInfoVersion:3 → IDs come via postMessage (frontend captures them
        // and sends as bodyWabaId / bodyPhoneNumberId). No signedRequest needed.
        // sessionInfoVersion:2 fallback → decode from signedRequest payload.
        let wabaId        = bodyWabaId        || null;
        let phoneNumberId = bodyPhoneNumberId || null;

        if (wabaId && phoneNumberId) {
            console.log(`[EmbeddedSignup] ✅ Step 1 (postMessage) — wabaId: ${wabaId}, phoneNumberId: ${phoneNumberId}`);
        } else {
            // Fallback: try signedRequest (sessionInfoVersion:2)
            const srPayload = decodeSignedRequestPayload(signedRequest);
            console.log(`[EmbeddedSignup] Step 1 — decoded signedRequest keys: ${Object.keys(srPayload || {}).join(", ") || "none (decode failed)"}`);
            const appData = srPayload?.app_data || {};
            const srWabaId        = appData.waba_id        || srPayload?.waba_id;
            const srPhoneNumberId = appData.phone_number_id || srPayload?.phone_number_id;
            if (srWabaId) { wabaId        = srWabaId;        console.log(`[EmbeddedSignup] Step 1 — wabaId from signedRequest: ${wabaId}`); }
            if (srPhoneNumberId) { phoneNumberId = srPhoneNumberId; console.log(`[EmbeddedSignup] Step 1 — phoneNumberId from signedRequest: ${phoneNumberId}`); }
            if (!srWabaId && !srPhoneNumberId) {
                console.log(`[EmbeddedSignup] Step 1 — no IDs in postMessage or signedRequest. Will run discovery.`);
            }
        }

        // ── Step 2: Exchange code → user access token (always needed) ─────────
        let userAccessToken;
        try {
            const tokenRes = await axios.get(`${GRAPH}/oauth/access_token`, {
                params: { client_id: appId, client_secret: appSecret, code },
            });
            userAccessToken = tokenRes.data.access_token;
            console.log(`[EmbeddedSignup] ✅ Step 2 — code exchanged for user access token`);
        } catch (err) {
            const msg = err.response?.data?.error?.message || "Failed to exchange authorization code";
            console.error(`[EmbeddedSignup] ❌ Step 2 — code exchange failed: ${msg}`);
            return res.status(400).json({ status: "error", message: msg });
        }

        // ── Step 2c: Exchange short-lived token → long-lived token (~60 days) ──
        // The short-lived user token expires in ~1 hour. Exchange it for a long-lived
        // token so stored credentials remain valid and can query the WABA/phone APIs.
        let longLivedToken = userAccessToken;
        try {
            const llRes = await axios.get(`${GRAPH}/oauth/access_token`, {
                params: {
                    grant_type:       "fb_exchange_token",
                    client_id:        appId,
                    client_secret:    appSecret,
                    fb_exchange_token: userAccessToken,
                },
            });
            longLivedToken = llRes.data.access_token;
            console.log(`[EmbeddedSignup] ✅ Step 2c — long-lived token obtained (expires_in: ${llRes.data.expires_in}s)`);
        } catch (err) {
            console.warn(`[EmbeddedSignup] ⚠️ Step 2c — long-lived token exchange failed, falling back to short-lived token: ${err.response?.data?.error?.message || err.message}`);
        }

        // ── Step 2b: Re-connection shortcut ───────────────────────────────────
        // If this user already has a WABA configured in the DB, re-use its ID
        // instead of running the full discovery cascade.  This is the common
        // case when a company admin re-authorises to refresh their session.
        // NOTE: Never reuse phoneNumberId from DB — user may have selected a
        // different number in the OAuth flow. Let Step 4 resolve it.
        if (!wabaId) {
            const User = require("../models/userModel");
            const existingUser = await User.findById(userId).select("whatsappWaba").lean();
            const existingWabaId = existingUser?.whatsappWaba?.wabaId;
            if (existingWabaId) {
                wabaId = existingWabaId;
                console.log(`[EmbeddedSignup] ✅ Step 2b (re-connection shortcut) — reusing existing wabaId: ${wabaId} | phoneNumberId from signedRequest: ${phoneNumberId || "none (will resolve in Step 4)"}`);
            }
        }

        // ── Step 3: Discover WABA if still unknown ────────────────────────────
        if (!wabaId) {
            try {
                const wabaRes = await axios.get(`${GRAPH}/me/whatsapp_business_accounts`, {
                    params: { access_token: userAccessToken, fields: "id,name,creation_time" },
                });
                const list = (wabaRes.data?.data || [])
                    .sort((a, b) => new Date(b.creation_time || 0) - new Date(a.creation_time || 0));
                if (list.length) {
                    wabaId = list[0].id;
                    console.log(`[EmbeddedSignup] ✅ Step 3a (/me/whatsapp_business_accounts) — wabaId: ${wabaId}`);
                } else {
                    console.log(`[EmbeddedSignup] Step 3a — endpoint returned 0 WABAs`);
                }
            } catch (err) {
                console.warn(`[EmbeddedSignup] Step 3a failed: ${err.response?.data?.error?.message || err.message}`);
            }
        }

        if (!wabaId) {
            try {
                const bizRes = await axios.get(`${GRAPH}/me/businesses`, {
                    params: { access_token: userAccessToken, fields: "id,whatsapp_business_accounts{id,name,creation_time}" },
                });
                for (const biz of (bizRes.data?.data || [])) {
                    const wabas = (biz.whatsapp_business_accounts?.data || [])
                        .sort((a, b) => new Date(b.creation_time || 0) - new Date(a.creation_time || 0));
                    if (wabas.length) { wabaId = wabas[0].id; break; }
                }
                if (wabaId) {
                    console.log(`[EmbeddedSignup] ✅ Step 3b (/me/businesses) — wabaId: ${wabaId}`);
                } else {
                    console.log(`[EmbeddedSignup] Step 3b — no WABAs found via businesses`);
                }
            } catch (err) {
                console.warn(`[EmbeddedSignup] Step 3b failed: ${err.response?.data?.error?.message || err.message}`);
            }
        }

        // Step 3c: Client WABAs shared into our BM — try FIRST because connecting
        // users bring their own WABA as a client, not a BM-owned WABA.
        if (!wabaId && process.env.META_BUSINESS_MANAGER_ID) {
            try {
                const clientRes = await axios.get(
                    `${GRAPH}/${process.env.META_BUSINESS_MANAGER_ID}/client_whatsapp_business_accounts`,
                    { params: { access_token: systemToken, fields: "id,name,creation_time", limit: 50 } }
                );
                const list = (clientRes.data?.data || [])
                    .sort((a, b) => new Date(b.creation_time || 0) - new Date(a.creation_time || 0));
                console.log(`[EmbeddedSignup] Step 3c (BM client WABAs) — found ${list.length}: ${list.map(w => `${w.id}(${w.name})`).join(", ") || "none"}`);
                if (list.length) {
                    wabaId = list[0].id;
                    console.log(`[EmbeddedSignup] ✅ Step 3c — selected wabaId: ${wabaId}`);
                }
            } catch (err) {
                console.warn(`[EmbeddedSignup] Step 3c (BM client) failed: ${err.response?.data?.error?.message || err.message}`);
            }
        }

        // Step 3d: WABAs owned by our BM — fallback only (these are internal test/platform WABAs)
        if (!wabaId && process.env.META_BUSINESS_MANAGER_ID) {
            try {
                const bmRes = await axios.get(
                    `${GRAPH}/${process.env.META_BUSINESS_MANAGER_ID}/owned_whatsapp_business_accounts`,
                    { params: { access_token: systemToken, fields: "id,name,creation_time", limit: 50 } }
                );
                const list = (bmRes.data?.data || [])
                    .sort((a, b) => new Date(b.creation_time || 0) - new Date(a.creation_time || 0));
                console.log(`[EmbeddedSignup] Step 3d (BM owned WABAs) — found ${list.length}: ${list.map(w => `${w.id}(${w.name})`).join(", ") || "none"}`);
                if (list.length) {
                    wabaId = list[0].id;
                    console.log(`[EmbeddedSignup] ✅ Step 3d — selected wabaId: ${wabaId}`);
                }
            } catch (err) {
                console.warn(`[EmbeddedSignup] Step 3d (BM owned) failed: ${err.response?.data?.error?.message || err.message} — system token may be expired`);
            }
        }

        if (!wabaId) {
            console.error(`[EmbeddedSignup] ❌ All WABA discovery steps failed — wabaId is undefined. Check META_SYSTEM_USER_TOKEN validity and BM permissions.`);
            return res.status(400).json({
                status:  "error",
                message: "Could not determine your WhatsApp Business Account. Please use the 'Manual Connect' option and enter your WABA details directly. If the problem persists, ensure your Meta System User Token is still valid in Meta Business Suite.",
            });
        }

        // ── Step 4: Resolve phone number display string + verified name ──────────
        // If phoneNumberId came from postMessage, query it directly with the user
        // access token (system token may not have access to a freshly-onboarded WABA).
        // Fall back to listing all WABA phone numbers via system token.
        let phoneNumber, verifiedName;

        if (phoneNumberId) {
            // Strategy A: direct lookup by ID using user token
            try {
                const directRes = await axios.get(`${GRAPH}/${phoneNumberId}`, {
                    params: { access_token: userAccessToken, fields: "id,display_phone_number,verified_name,status" },
                });
                phoneNumber  = directRes.data?.display_phone_number || "";
                verifiedName = directRes.data?.verified_name || "";
                console.log(`[EmbeddedSignup] ✅ Step 4A (direct phone lookup) — id: ${phoneNumberId} | number: ${phoneNumber} | name: ${verifiedName}`);
            } catch (err) {
                console.warn(`[EmbeddedSignup] Step 4A failed: ${err.response?.data?.error?.message || err.message} — trying system token`);
                // Strategy B: same call but system token
                try {
                    const sysRes = await axios.get(`${GRAPH}/${phoneNumberId}`, {
                        params: { access_token: systemToken, fields: "id,display_phone_number,verified_name,status" },
                    });
                    phoneNumber  = sysRes.data?.display_phone_number || "";
                    verifiedName = sysRes.data?.verified_name || "";
                    console.log(`[EmbeddedSignup] ✅ Step 4B (system token lookup) — number: ${phoneNumber}`);
                } catch (err2) {
                    console.warn(`[EmbeddedSignup] Step 4B also failed: ${err2.response?.data?.error?.message || err2.message} — continuing with empty display fields`);
                    phoneNumber  = "";
                    verifiedName = "";
                }
            }
        } else {
            // No phoneNumberId — list all phones for WABA, pick first
            try {
                const phoneRes = await axios.get(`${GRAPH}/${wabaId}/phone_numbers`, {
                    params: { access_token: systemToken, fields: "id,display_phone_number,verified_name,status" },
                });
                const phones = phoneRes.data?.data || [];
                console.log(`[EmbeddedSignup] Step 4C — Meta returned ${phones.length} phone(s) for wabaId ${wabaId}:`);
                phones.forEach((p, i) => console.log(`  [${i}] id: ${p.id} | number: ${p.display_phone_number} | name: ${p.verified_name}`));
                if (!phones.length) {
                    return res.status(400).json({ status: "error", message: "No phone numbers found on this WhatsApp Business Account." });
                }
                const phone  = phones[0];
                phoneNumberId = phone.id;
                phoneNumber   = phone.display_phone_number;
                verifiedName  = phone.verified_name || "";
                console.log(`[EmbeddedSignup] ✅ Step 4C — selected: id=${phoneNumberId} | number=${phoneNumber}`);
            } catch (err) {
                const msg = err.response?.data?.error?.message || "Failed to retrieve phone numbers";
                console.error(`[EmbeddedSignup] ❌ Step 4C failed: ${msg}`);
                return res.status(400).json({ status: "error", message: msg });
            }
        }

        // ── Step 5: Subscribe WABA to our app (enables webhook delivery) ───────
        // Use permanent system user token (never expires) — falls back to longLivedToken (60 days).
        try {
            const step5Token = systemToken || longLivedToken;
            await axios.post(
                `${GRAPH}/${wabaId}/subscribed_apps`,
                {},
                { headers: { Authorization: `Bearer ${step5Token}` } }
            );
            console.log(`[EmbeddedSignup] ✅ Step 5 — WABA subscribed to app webhook (token: ${systemToken ? "permanent system user" : "longLived user"})`);
        } catch (subErr) {
            console.warn(`[EmbeddedSignup] ⚠️ Step 5 — webhook subscription failed (non-fatal): ${subErr?.response?.data?.error?.message || subErr.message}`);
        }

        // ── Step 6: Conflict check — same WABA connected to another user? ──────
        const existing = await User.findOne({
            "whatsappWaba.wabaId":      wabaId,
            "whatsappWaba.isConnected": true,
            _id:                        { $ne: userId },
        }).select("email").lean();

        if (existing) {
            return res.status(409).json({
                status:         "error",
                message:        "This WhatsApp Business Account is already connected to another account.",
                connectedEmail: existing.email,
            });
        }

        // ── Step 7: Persist credentials ────────────────────────────────────────
        // Use longLivedToken (from user OAuth flow) — it has proven access to this WABA.
        // systemToken (Voycell's system user) will only gain access after Step 8 assigns it.
        // Once Step 8 succeeds on future reconnects, systemToken can be used; for now
        // longLivedToken (~60 days) ensures all profile/messaging APIs work immediately.
        await User.findByIdAndUpdate(userId, {
            $set: {
                "whatsappWaba.isConnected":       true,
                "whatsappWaba.wabaId":            wabaId,
                "whatsappWaba.businessAccountId": wabaId,
                "whatsappWaba.phoneNumberId":     phoneNumberId,
                "whatsappWaba.phoneNumber":       phoneNumber,
                "whatsappWaba.displayName":       verifiedName,
                "whatsappWaba.accessToken":       longLivedToken,
            },
        });

        console.log(`[EmbeddedSignup] ✅ Connected — wabaId: ${wabaId}, phoneNumberId: ${phoneNumberId}`);

        // ── Step 8: Assign system user to new WABA ────────────────────────────
        // Use userAccessToken (just granted by user) to make the assignment —
        // systemToken has no access to the WABA until after assignment completes.
        try {
            const meRes = await axios.get(`${GRAPH}/me`, { params: { access_token: systemToken } });
            const systemUserId = meRes.data?.id;
            if (systemUserId) {
                await axios.post(
                    `${GRAPH}/${wabaId}/assigned_users`,
                    { user: systemUserId, tasks: ["MANAGE", "DEVELOP", "MANAGE_TEMPLATES"] },
                    { params: { access_token: userAccessToken } }
                );
                console.log(`[EmbeddedSignup] ✅ Step 8 — system user ${systemUserId} assigned to wabaId: ${wabaId}`);

                // Re-subscribe with permanent system user token — overwrites the 60-day
                // longLivedToken subscription from Step 5 with one that never expires.
                try {
                    await axios.post(
                        `${GRAPH}/${wabaId}/subscribed_apps`,
                        {},
                        { headers: { Authorization: `Bearer ${systemToken}` } }
                    );
                    console.log(`[EmbeddedSignup] ✅ Step 8b — WABA re-subscribed with permanent system user token`);
                } catch (subErr) {
                    console.warn(`[EmbeddedSignup] ⚠️ Step 8b — re-subscription with system token failed (non-fatal): ${subErr?.response?.data?.error?.message || subErr.message}`);
                }
            }
        } catch (err) {
            console.warn(`[EmbeddedSignup] ⚠️ Step 8 — failed to assign system user to WABA: ${err.response?.data?.error?.message || err.message}`);
        }

        return res.status(200).json({
            status:  "success",
            message: "WhatsApp connected successfully",
            data:    { wabaId, phoneNumberId, phoneNumber, displayName: verifiedName },
        });

    } catch (error) {
        console.error("[EmbeddedSignup] Unhandled error:", error.response?.data || error.message);
        return res.status(500).json({
            status:  "error",
            message: error.response?.data?.error?.message || "Internal server error",
        });
    }
};

exports.markChatRead = async (req, res) => {
    try {
        const userId = req.user._id;
        const { chatNumber } = req.body;
        if (!chatNumber) return res.status(400).json({ message: "chatNumber required" });

        await User.findOneAndUpdate(
            { _id: userId, "whatsappWaba.chats.chatNumber": chatNumber },
            { $set: { "whatsappWaba.chats.$.unreadCount": 0, "whatsappWaba.chats.$.lastReadAt": new Date() } }
        );

        return res.json({ success: true });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Failed to mark chat as read" });
    }
};
