const User = require("../models/userModel");
const crypto = require("crypto");

const generateApiKey = async (req, res) => {
  try {
    const userId = req.user._id;

    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({ status: "error", message: "User not found" });
    }

    // Generate a random static token — never expires, stored in DB
    const token = "voy_" + crypto.randomBytes(32).toString("hex");
    await User.findByIdAndUpdate(userId, { externalApiKey: token });

    return res.status(200).json({
      status: "success",
      message: "API key generated successfully",
      data: {
        apiKey: token,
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

const getCurrentApiKey = async (req, res) => {
  try {
    const userId = req.user._id;

    const user = await User.findById(userId).select("externalApiKey email _id");
    if (!user) {
      return res.status(404).json({ status: "error", message: "User not found" });
    }

    if (!user.externalApiKey) {
      return res.status(404).json({ status: "error", message: "No API key generated yet. Click Generate." });
    }

    return res.status(200).json({
      status: "success",
      message: "API key retrieved successfully",
      data: {
        apiKey: user.externalApiKey,
        userId: user._id,
        email: user.email,
      },
    });
  } catch (error) {
    console.error("Get API key error:", error);
    return res.status(500).json({ status: "error", message: "Failed to retrieve API key", error: error.message });
  }
};

module.exports = { generateApiKey, getCurrentApiKey };
