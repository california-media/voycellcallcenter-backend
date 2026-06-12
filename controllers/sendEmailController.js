require('dotenv').config();
const User = require('../models/userModel');
const { sendEmailForUser } = require('../utils/sendEmailForUser');

exports.sendEmail = async (req, res) => {
    const {
        emailProvider,
        to,
        subject,
        text,
        html,
    } = req.body;

    const userId = req.user?._id || req.headers["x-user-id"];

    if (!emailProvider) {
        return res.status(400).json({ status: "error", message: "Missing required field: emailProvider (google|microsoft|smtp)." });
    }
    if (!to) {
        return res.status(400).json({ status: "error", message: "Missing required field: to (recipient email)." });
    }
    if (!subject) {
        return res.status(400).json({ status: "error", message: "Missing required field: subject." });
    }
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(String(to).trim())) {
        return res.status(400).json({ status: "error", message: "Invalid recipient email format in 'to'." });
    }
    if (!userId) {
        return res.status(401).json({ status: "error", message: "Authentication required." });
    }

    try {
        const user = await User.findById(userId).exec();
        if (!user) {
            return res.status(401).json({ status: "error", message: "Authenticated user not found." });
        }

        await sendEmailForUser(user, { emailProvider, to, subject, html, text });
        return res.status(200).json({ status: "success", message: "Email Sent" });

    } catch (err) {
        console.error("sendEmail error:", err?.cause?.response?.data || err?.cause?.message || err.message);
        const code = err.code;
        if (code === "NOT_CONNECTED" || code === "AUTH_FAILED") {
            return res.status(401).json({ status: "error", message: err.message });
        }
        if (code === "INVALID_PROVIDER") {
            return res.status(400).json({ status: "error", message: err.message });
        }
        return res.status(500).json({ status: "error", message: err.message });
    }
};