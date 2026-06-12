const { google } = require("googleapis");
const axios = require("axios");
const nodemailer = require("nodemailer");

const CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;
const REDIRECT_URI = process.env.GOOGLE_REDIRECT_URI;

/**
 * Send an email on behalf of a user using their connected provider.
 * Works in both Lambda and traditional server environments (no localhost HTTP).
 *
 * @param {object} user  - Mongoose User document (must have .save())
 * @param {object} opts
 * @param {string} opts.emailProvider - "google" | "microsoft" | "smtp"
 * @param {string} opts.to            - recipient email
 * @param {string} opts.subject       - email subject
 * @param {string} [opts.html]        - HTML body
 * @param {string} [opts.text]        - plain text fallback
 * @returns {Promise<void>}           - resolves on success, throws on failure
 */
async function sendEmailForUser(user, { emailProvider, to, subject, html, text }) {
  const provider = String(emailProvider || "").toLowerCase();
  const TAG = `[sendEmailForUser:${provider}]`;

  console.log(`${TAG} start — to=${to} subject="${subject}" userId=${user._id}`);

  if (provider === "google") {
    console.log(`${TAG} checking Google connection — googleConnected=${user.googleConnected} hasRefreshToken=${!!user.googleRefreshToken} googleEmail=${user.googleEmail}`);
    if (!user.googleConnected || !user.googleRefreshToken || !user.googleEmail) {
      console.error(`${TAG} Google not connected`);
      throw Object.assign(new Error("Google account not connected."), { code: "NOT_CONNECTED" });
    }

    const oAuth2Client = new google.auth.OAuth2(CLIENT_ID, CLIENT_SECRET, REDIRECT_URI);
    oAuth2Client.setCredentials({ refresh_token: user.googleRefreshToken });

    let accessToken;
    try {
      console.log(`${TAG} refreshing Google access token...`);
      const tokenResponse = await oAuth2Client.getAccessToken();
      accessToken = tokenResponse?.token || tokenResponse;
      if (!accessToken) throw new Error("No access token returned.");
      console.log(`${TAG} Google token refreshed OK`);
    } catch (err) {
      console.error(`${TAG} Google token refresh FAILED:`, err.message);
      user.googleConnected = false;
      user.googleRefreshToken = null;
      user.googleAccessToken = null;
      await user.save();
      throw Object.assign(new Error("Google token refresh failed. Reconnect Google account."), { code: "AUTH_FAILED", cause: err });
    }

    const gmail = google.gmail({ version: "v1", auth: oAuth2Client });
    const messageParts = [
      `From: ${user.googleEmail}`,
      `To: ${to}`,
      `Subject: ${subject}`,
      "MIME-Version: 1.0",
      "Content-Type: text/html; charset=UTF-8",
      "",
      html || text || "",
    ];
    const encodedMessage = Buffer.from(messageParts.join("\n"))
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");

    try {
      console.log(`${TAG} calling Gmail API send...`);
      await gmail.users.messages.send({ userId: "me", requestBody: { raw: encodedMessage } });
      console.log(`${TAG} Gmail send SUCCESS`);
    } catch (sendErr) {
      const errMsg = sendErr?.message || "";
      console.error(`${TAG} Gmail send FAILED:`, errMsg, sendErr?.response?.data || "");
      if (errMsg.toLowerCase().includes("invalid") || errMsg.toLowerCase().includes("auth")) {
        user.googleConnected = false;
        user.googleRefreshToken = null;
        user.googleAccessToken = null;
        await user.save();
        throw Object.assign(new Error("Google auth failed while sending. Reconnect Google account."), { code: "AUTH_FAILED", cause: sendErr });
      }
      throw Object.assign(new Error("Gmail send failed."), { code: "SEND_FAILED", cause: sendErr });
    }

  } else if (provider === "microsoft") {
    console.log(`${TAG} checking Microsoft connection — microsoftConnected=${user.microsoftConnected} hasToken=${!!user.microsoftAccessToken} microsoftEmail=${user.microsoftEmail}`);
    if (!user.microsoftConnected || !user.microsoftAccessToken || !user.microsoftEmail) {
      console.error(`${TAG} Microsoft not connected`);
      throw Object.assign(new Error("Microsoft account not connected."), { code: "NOT_CONNECTED" });
    }

    const token = user.microsoftAccessToken;

    try {
      console.log(`${TAG} validating Microsoft token...`);
      await axios.get("https://graph.microsoft.com/v1.0/me", {
        headers: { Authorization: `Bearer ${token}` },
      });
      console.log(`${TAG} Microsoft token valid`);
    } catch (err) {
      console.error(`${TAG} Microsoft token validation FAILED:`, err?.response?.data || err.message);
      user.microsoftConnected = false;
      user.microsoftAccessToken = null;
      await user.save();
      throw Object.assign(new Error("Microsoft token expired. Reconnect Microsoft account."), { code: "AUTH_FAILED", cause: err });
    }

    try {
      console.log(`${TAG} calling Microsoft sendMail...`);
      await axios.post("https://graph.microsoft.com/v1.0/me/sendMail", {
        message: {
          subject,
          body: { contentType: html ? "HTML" : "Text", content: html || text || "" },
          toRecipients: [{ emailAddress: { address: to } }],
          from: { emailAddress: { address: user.microsoftEmail } },
        },
        saveToSentItems: true,
      }, {
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      });
      console.log(`${TAG} Microsoft sendMail SUCCESS`);
    } catch (sendErr) {
      const status = sendErr?.response?.status;
      console.error(`${TAG} Microsoft sendMail FAILED status=${status}:`, sendErr?.response?.data || sendErr.message);
      if (status === 401 || status === 403) {
        user.microsoftConnected = false;
        user.microsoftAccessToken = null;
        await user.save();
        throw Object.assign(new Error("Microsoft auth failed while sending. Reconnect Microsoft account."), { code: "AUTH_FAILED", cause: sendErr });
      }
      throw Object.assign(new Error("Microsoft sendMail failed."), { code: "SEND_FAILED", cause: sendErr });
    }

  } else if (provider === "smtp") {
    console.log(`${TAG} checking SMTP config — smtpConnected=${user.smtpConnected} host=${user.smtpHost} port=${user.smtpPort} user=${user.smtpUser}`);
    if (!user.smtpConnected || !user.smtpHost || !user.smtpPort || !user.smtpUser || !user.smtpPass) {
      console.error(`${TAG} SMTP not configured`);
      throw Object.assign(new Error("SMTP not connected or incomplete config."), { code: "NOT_CONNECTED" });
    }

    const transporter = nodemailer.createTransport({
      host: user.smtpHost,
      port: user.smtpPort,
      secure: !!user.smtpSecure,
      auth: { user: user.smtpUser, pass: user.smtpPass },
    });

    try {
      console.log(`${TAG} verifying SMTP connection...`);
      await transporter.verify();
      console.log(`${TAG} SMTP verify OK`);
    } catch (verifyErr) {
      console.error(`${TAG} SMTP verify FAILED:`, verifyErr.message);
      user.smtpConnected = false;
      await user.save();
      throw Object.assign(new Error("SMTP auth failed. Reconnect SMTP."), { code: "AUTH_FAILED", cause: verifyErr });
    }

    try {
      console.log(`${TAG} sending via SMTP...`);
      await transporter.sendMail({
        from: `"VOYCELL" <${user.smtpUser}>`,
        to,
        subject,
        text: text || "",
        html: html || "",
      });
      console.log(`${TAG} SMTP send SUCCESS`);
    } catch (sendErr) {
      console.error(`${TAG} SMTP send FAILED:`, sendErr.message);
      if (String(sendErr?.message || "").toLowerCase().includes("auth")) {
        user.smtpConnected = false;
        await user.save();
        throw Object.assign(new Error("SMTP auth failed while sending."), { code: "AUTH_FAILED", cause: sendErr });
      }
      throw Object.assign(new Error("SMTP send failed."), { code: "SEND_FAILED", cause: sendErr });
    }

  } else {
    console.error(`${TAG} unknown provider: "${emailProvider}"`);
    throw Object.assign(new Error(`Unknown emailProvider: ${emailProvider}`), { code: "INVALID_PROVIDER" });
  }
}

module.exports = { sendEmailForUser };
