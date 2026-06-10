const User = require("../models/userModel");
const { createTokenforUser } = require("../services/authentication");
const crypto = require("crypto");

// Existing behavior — JWT, 7 days (dynamic token for Voycell internal use)
const generateApiKey = async (req, res) => {
  try {
    const userId = req.user._id;
    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({ status: "error", message: "User not found" });
    }

    const apiKey = createTokenforUser(user);

    return res.status(200).json({
      status: "success",
      message: "API key generated successfully",
      data: {
        apiKey: apiKey,
        userId: user._id,
        email: user.email,
        generatedAt: new Date().toISOString(),
      },
    });
  } catch (error) {
    console.error("Generate API key error:", error);
    return res.status(500).json({ status: "error", message: "Failed to generate API key", error: error.message });
  }
};

// Existing behavior — returns dynamic JWT (same as generate)
const getCurrentApiKey = async (req, res) => {
  try {
    const userId = req.user._id;
    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({ status: "error", message: "User not found" });
    }

    const apiKey = createTokenforUser(user);

    return res.status(200).json({
      status: "success",
      message: "API key retrieved successfully",
      data: {
        apiKey: apiKey,
        userId: user._id,
        email: user.email,
      },
    });
  } catch (error) {
    console.error("Get API key error:", error);
    return res.status(500).json({ status: "error", message: "Failed to retrieve API key", error: error.message });
  }
};

// NEW — static token for external CRM integrations (never expires, stored in DB)
const generateStaticApiKey = async (req, res) => {
  try {
    const userId = req.user._id;
    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({ status: "error", message: "User not found" });
    }

    const token = "voycell_" + crypto.randomBytes(32).toString("hex");
    await User.findByIdAndUpdate(userId, { externalApiKey: token });

    return res.status(200).json({
      status: "success",
      message: "Static API key generated successfully",
      data: {
        apiKey: token,
        userId: user._id,
        email: user.email,
        generatedAt: new Date().toISOString(),
      },
    });
  } catch (error) {
    console.error("Generate static API key error:", error);
    return res.status(500).json({ status: "error", message: "Failed to generate static API key", error: error.message });
  }
};

// NEW — returns existing static token from DB
const getStaticApiKey = async (req, res) => {
  try {
    const userId = req.user._id;
    const user = await User.findById(userId).select("externalApiKey email _id");
    if (!user) {
      return res.status(404).json({ status: "error", message: "User not found" });
    }

    if (!user.externalApiKey) {
      return res.status(404).json({ status: "error", message: "No static API key generated yet" });
    }

    return res.status(200).json({
      status: "success",
      data: {
        apiKey: user.externalApiKey,
        userId: user._id,
        email: user.email,
      },
    });
  } catch (error) {
    console.error("Get static API key error:", error);
    return res.status(500).json({ status: "error", message: "Failed to retrieve static API key", error: error.message });
  }
};

// Set/get external callback URL (internal UI use, JWT auth)
const setExternalCallbackUrl = async (req, res) => {
  try {
    const { callbackUrl } = req.body;
    if (!callbackUrl) {
      return res.status(400).json({ status: "error", message: "callbackUrl is required" });
    }
    await User.findByIdAndUpdate(req.user._id, { externalCallbackUrl: callbackUrl });
    return res.json({ status: "success", callbackUrl });
  } catch (error) {
    return res.status(500).json({ status: "error", message: error.message });
  }
};

const getExternalCallbackUrl = async (req, res) => {
  try {
    const user = await User.findById(req.user._id).select("externalCallbackUrl").lean();
    return res.json({ status: "success", callbackUrl: user?.externalCallbackUrl || null });
  } catch (error) {
    return res.status(500).json({ status: "error", message: error.message });
  }
};

module.exports = { generateApiKey, getCurrentApiKey, generateStaticApiKey, getStaticApiKey, setExternalCallbackUrl, getExternalCallbackUrl };
