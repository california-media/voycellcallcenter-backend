const User = require("../../models/userModel");
const Subscription = require("../../models/Subscription");
const Invoice = require("../../models/Invoice");
const crypto = require("crypto");
const https = require("https");
const mongoose = require("mongoose");
const { sendEmailChangeVerification } = require("../../utils/emailUtils");
const FRONTEND_URL = process.env.FRONTEND_URL || "http://localhost:3000";
const getDeviceToken = require("../../services/yeastarTokenService").getDeviceToken;
const axios = require("axios");
const { getConfig } = require("../../utils/getConfig");
const { findExtensionConflict, validateExtensionList } = require("../../services/extensionOwnership");

// Yeastar PBX devices use self-signed / private-CA certificates.
// Node.js rejects these by default; Postman ignores them.
const pbxHttpsAgent = new https.Agent({ rejectUnauthorized: false });

const friendlyMongoError = (err) => {
  if (err.code === 11000 || err.code === 11001) {
    const key = Object.keys(err.keyPattern || {})[0] || "";
    if (key.includes("email")) return "An account with this email already exists.";
    if (key.includes("phonenumbers") || key.includes("number")) return "This mobile number is already registered to another account.";
    return "A duplicate value was found. Please check the entered data.";
  }
  return err.message || "Internal Server Error";
};

// exports.getAllCompanyAdmins = async (req, res) => {
//   try {
//     let page = parseInt(req.body.page) || 1;
//     let limit = parseInt(req.body.limit) || 10;
//     let skip = (page - 1) * limit;

//     const search = req.body.search?.trim() || "";

//     const searchQuery = search
//       ? {
//         $or: [
//           { firstname: { $regex: search, $options: "i" } },
//           { lastname: { $regex: search, $options: "i" } },
//           { email: { $regex: search, $options: "i" } },
//           { "PBXDetails.PBX_EXTENSION_NUMBER": { $regex: search, $options: "i" } },
//           { telephone: { $regex: search, $options: "i" } },
//           { "phonenumbers.number": { $regex: search, $options: "i" } },
//         ],
//       }
//       : {};

//     const [companyAdmins, totalAdmins] = await Promise.all([
//       User.find({ role: "companyAdmin", ...searchQuery })
//         .select(
//           "_id firstname lastname email createdAt extensionNumber PBXDetails telephone phonenumbers sipSecret extensionStatus accountStatus userInfo.companyName planStatus trialStartedAt trialEndsAt trialDurationDays"
//         )
//         .skip(skip)
//         .limit(limit)
//         .lean(),
//       User.countDocuments({ role: "companyAdmin", ...searchQuery }),
//     ]);

//     // Attach active subscription info (plan name) for each company admin
//     const userIds = companyAdmins.map((u) => u._id);
//     const subscriptions = await Subscription.find({
//       userId: { $in: userIds },
//       status: { $in: ["active", "trialing", "paused"] },
//     }).populate("planId", "name").lean();

//     const subMap = {};
//     subscriptions.forEach((s) => { subMap[s.userId.toString()] = s; });

//     const data = companyAdmins.map((u) => ({
//       ...u,
//       subscription: subMap[u._id.toString()] || null,
//     }));

//     res.status(200).json({
//       status: "success",
//       message: "company admin fetched",
//       page,
//       limit,
//       totalAdmins,
//       totalPages: Math.ceil(totalAdmins / limit),
//       data,
//     });
//   } catch (error) {
//     res.status(500).json({ error: "Internal Server Error" });
//   }
// };


exports.getAllCompanyAdmins = async (req, res) => {
  try {
    let page = parseInt(req.body.page) || 1;
    let limit = parseInt(req.body.limit) || 10;
    let skip = (page - 1) * limit;

    const search = req.body.search?.trim() || "";

    // 🔍 STEP 1: Find matching agents (users)
    let agentAdminIds = [];

    if (search) {
      const agents = await User.find({
        role: "user",
        $or: [
          { firstname: { $regex: search, $options: "i" } },
          { lastname: { $regex: search, $options: "i" } },
          { email: { $regex: search, $options: "i" } },
          { telephone: { $regex: search, $options: "i" } },
          { "phonenumbers.number": { $regex: search, $options: "i" } },
          { "PBXDetails.PBX_EXTENSION_NUMBER": { $regex: search, $options: "i" } },
        ],
      }).select("createdByWhichCompanyAdmin");

      agentAdminIds = agents
        .map((a) => a.createdByWhichCompanyAdmin)
        .filter((id) => id); // remove null
    }

    // 🔍 STEP 2: Build company admin query
    const companyAdminQuery = {
      role: "companyAdmin",
    };

    if (search) {
      companyAdminQuery.$or = [
        // 🔹 Admin fields
        { firstname: { $regex: search, $options: "i" } },
        { lastname: { $regex: search, $options: "i" } },
        { email: { $regex: search, $options: "i" } },
        { telephone: { $regex: search, $options: "i" } },
        { "phonenumbers.number": { $regex: search, $options: "i" } },
        { "PBXDetails.PBX_EXTENSION_NUMBER": { $regex: search, $options: "i" } },

        // 🔹 Company name
        { "userInfo.companyName": { $regex: search, $options: "i" } },

        // 🔹 Match via agent
        { _id: { $in: agentAdminIds } },
      ];
    }

    // 🔍 STEP 2b: Apply additional filters from request body
    const { accountStatus, extensionStatus, deviceId, planStatus, accessPaused, startDate, endDate } = req.body;

    if (accountStatus && accountStatus !== "all") {
      companyAdminQuery.accountStatus = accountStatus;
    }
    if (extensionStatus !== undefined && extensionStatus !== null) {
      companyAdminQuery.extensionStatus = extensionStatus === true || extensionStatus === "true";
    }
    if (deviceId && deviceId !== "all") {
      companyAdminQuery["PBXDetails.assignedDeviceId"] = deviceId;
    }
    if (planStatus && planStatus !== "all") {
      companyAdminQuery.planStatus = planStatus;
    }
    if (accessPaused !== undefined && accessPaused !== null) {
      companyAdminQuery.accessPausedByAdmin = accessPaused === true || accessPaused === "true";
    }
    if (startDate || endDate) {
      companyAdminQuery.createdAt = {};
      if (startDate) companyAdminQuery.createdAt.$gte = new Date(startDate);
      if (endDate) {
        const end = new Date(endDate);
        end.setHours(23, 59, 59, 999);
        companyAdminQuery.createdAt.$lte = end;
      }
    }

    // 🔍 STEP 3: Fetch company admins
    const [companyAdmins, totalAdmins] = await Promise.all([
      User.find(companyAdminQuery)
        .select(
          "_id firstname lastname email createdAt extensionNumber PBXDetails telephone phonenumbers sipSecret extensionStatus accountStatus userInfo.companyName planStatus trialStartedAt trialEndsAt trialDurationDays accessPausedByAdmin accessPausedAt isVerified emailVerified creditBalance assignedExtensions isTestAccount"
        )
        .skip(skip)
        .limit(limit)
        .lean(),

      User.countDocuments(companyAdminQuery),
    ]);

    // 🔍 STEP 4: Attach subscription info
    const userIds = companyAdmins.map((u) => u._id);

    const subscriptions = await Subscription.find({
      userId: { $in: userIds },
      status: { $in: ["active", "trialing", "paused"] },
    })
      .populate("planId", "name")
      .lean();

    const subMap = {};
    subscriptions.forEach((s) => {
      subMap[s.userId.toString()] = s;
    });

    const data = companyAdmins.map((u) => ({
      ...u,
      subscription: subMap[u._id.toString()] || null,
    }));

    // ✅ FINAL RESPONSE
    res.status(200).json({
      status: "success",
      message: "company admin fetched",
      page,
      limit,
      totalAdmins,
      totalPages: Math.ceil(totalAdmins / limit),
      data,
    });
  } catch (error) {
    console.error("Error in getAllCompanyAdmins:", error);
    res.status(500).json({ error: "Internal Server Error" });
  }
};


exports.getAllCompanyAdminsByDevice = async (req, res) => {
  try {
    let page = parseInt(req.body.page) || 1;
    let limit = parseInt(req.body.limit) || 10;
    let skip = (page - 1) * limit;

    const search = req.body.search?.trim() || "";
    const deviceId = req.body.deviceId || null;

    // 🔍 Search Query
    const searchQuery = search
      ? {
        $or: [
          { firstname: { $regex: search, $options: "i" } },
          { lastname: { $regex: search, $options: "i" } },
          { email: { $regex: search, $options: "i" } },
          { "PBXDetails.PBX_EXTENSION_NUMBER": { $regex: search, $options: "i" } },
          { telephone: { $regex: search, $options: "i" } },
          { "phonenumbers.number": { $regex: search, $options: "i" } },
        ],
      }
      : {};

    // 🧠 Base Query
    let query = {
      role: "companyAdmin",
      ...searchQuery,
    };

    // 🆕 Device Filter (if provided)
    if (deviceId) {
      query["PBXDetails.assignedDeviceId"] = deviceId;
    }

    const companyAdmins = await User.find(query)
      .select(
        "_id firstname lastname email createdAt extensionNumber telephone phonenumbers sipSecret extensionStatus accountStatus userInfo.companyName PBXDetails"
      )
      .skip(skip)
      .limit(limit)
      .lean();

    const totalAdmins = await User.countDocuments(query);

    res.status(200).json({
      status: "success",
      message: "company admin fetched",
      page,
      limit,
      deviceId,
      totalAdmins,
      totalPages: Math.ceil(totalAdmins / limit),
      data: companyAdmins,
    });
  } catch (error) {
    res.status(500).json({ error: "Internal Server Error" });
  }
};

exports.getAgentsOfCompanyAdmin = async (req, res) => {
  try {
    const adminId = req.body.adminId;
    if (!adminId) {
      return res.status(400).json({ message: "adminId is required" });
    }

    let page = parseInt(req.body.page) || 1;
    let limit = parseInt(req.body.limit) || 10;
    let skip = (page - 1) * limit;

    const search = req.body.search?.trim() || "";

    const searchQuery = search
      ? {
        $or: [
          { firstname: { $regex: search, $options: "i" } },
          { lastname: { $regex: search, $options: "i" } },
          { email: { $regex: search, $options: "i" } },
          { "PBXDetails.PBX_EXTENSION_NUMBER": { $regex: search, $options: "i" } },
          { telephone: { $regex: search, $options: "i" } },
          { "phonenumbers.number": { $regex: search, $options: "i" } },
        ],
      }
      : {};

    const agents = await User.find({
      role: "user",
      createdByWhichCompanyAdmin: adminId,
      ...searchQuery,
    })
      .select(
        "_id firstname lastname email createdAt extensionNumber PBXDetails telephone phonenumbers sipSecret createdByWhichCompanyAdmin extensionStatus accountStatus isVerified emailVerified assignedExtensions"
      )
      .skip(skip)
      .limit(limit)
      .lean();

    const totalAgents = await User.countDocuments({
      role: "user",
      createdByWhichCompanyAdmin: adminId,
      ...searchQuery,
    });

    res.status(200).json({
      status: "success",
      message: "agents fetched",
      adminId,
      page,
      limit,
      totalAgents,
      totalPages: Math.ceil(totalAgents / limit),
      data: agents,
    });
  } catch (error) {
    res.status(500).json({ error: "Internal Server Error" });
  }
};

exports.getAgentsOfCompanyAdminByDevice = async (req, res) => {
  try {
    const adminId = req.body.adminId;
    const deviceId = req.body.deviceId || null;

    if (!adminId) {
      return res.status(400).json({ message: "adminId is required" });
    }

    let page = parseInt(req.body.page) || 1;
    let limit = parseInt(req.body.limit) || 10;
    let skip = (page - 1) * limit;

    const search = req.body.search?.trim() || "";

    const searchQuery = search
      ? {
        $or: [
          { firstname: { $regex: search, $options: "i" } },
          { lastname: { $regex: search, $options: "i" } },
          { email: { $regex: search, $options: "i" } },
          { "PBXDetails.PBX_EXTENSION_NUMBER": { $regex: search, $options: "i" } },
          { telephone: { $regex: search, $options: "i" } },
          { "phonenumbers.number": { $regex: search, $options: "i" } },
        ],
      }
      : {};

    // 🧠 Base Query
    let query = {
      role: "user",
      createdByWhichCompanyAdmin: adminId,
      ...searchQuery,
    };

    // 🆕 Device Filter
    if (deviceId) {
      query["PBXDetails.assignedDeviceId"] = deviceId;
    }

    const agents = await User.find(query)
      .select(
        "_id firstname lastname email createdAt extensionNumber telephone phonenumbers sipSecret createdByWhichCompanyAdmin extensionStatus accountStatus PBXDetails"
      )
      .skip(skip)
      .limit(limit)
      .lean();

    const totalAgents = await User.countDocuments(query);

    res.status(200).json({
      status: "success",
      message: "agents fetched",
      adminId,
      deviceId,
      page,
      limit,
      totalAgents,
      totalPages: Math.ceil(totalAgents / limit),
      data: agents,
    });
  } catch (error) {
    res.status(500).json({ error: "Internal Server Error" });
  }
};

exports.getCompanyAdminDetails = async (req, res) => {
  try {
    const adminId = req.body.adminId;

    const admin = await User.findOne({
      _id: adminId,
      role: "companyAdmin",
    })
      .select(
        "_id firstname lastname email createdAt extensionNumber telephone phonenumbers sipSecret extensionStatus accountStatus userInfo.companyName PBXDetails isVerified emailVerified assignedExtensions"
      )
      .lean();

    if (!admin) {
      return res.status(404).json({ message: "Company Admin not found" });
    }

    res.status(200).json({
      status: "success",
      message: "admin details fetched",
      data: admin,
    });
  } catch (error) {
    res.status(500).json({ error: "Internal Server Error" });
  }
};

exports.getAgentDetails = async (req, res) => {
  try {
    const agentId = req.body.agentId;

    const agent = await User.findOne({
      _id: agentId,
      role: "user",
    })
      .select(
        "_id firstname lastname email createdAt extensionNumber telephone phonenumbers sipSecret createdByWhichCompanyAdmin extensionStatus accountStatus PBXDetails"
      )
      .lean();

    if (!agent) {
      return res.status(404).json({ message: "Agent not found" });
    }

    // Also fetch admin details
    const admin = await User.findById(agent.createdByWhichCompanyAdmin)
      .select("_id firstname lastname email")
      .lean();

    res.status(200).json({
      status: "success",
      message: "agent details fetched",
      data: agent,
      admin,
    });
  } catch (error) {
    res.status(500).json({ error: "Internal Server Error" });
  }
};

exports.editCompanyAdminAndAgent = async (req, res) => {
  // const {FRONTEND_URL} = getConfig()
  try {
    const {
      userId,
      extensionNumber,
      telephone,
      status,
      newEmail,
      assignedDeviceId,
      PBX_EXTENSION_ID,
      PBX_SIP_SECRET,
      companyName,
      firstname,
      lastname,
    } = req.body;

    const PBX_EXTENSION_NUMBER = extensionNumber;
    const PBX_TELEPHONE = telephone;

    console.log("Edit Request Received:", {
      userId,
      extensionNumber,
      telephone,
      status,
      newEmail,
    });

    if (!userId) {
      return res.status(400).json({ error: "userId is required" });
    }

    // 🔍 Fetch user
    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({ error: "User not found" });
    }

    // 🔍 Detect role
    const isCompanyAdmin = user.role === "companyAdmin";
    const isAgentUser = user.role === "user";

    let selectedDevice = null;
    let deviceOwnerSuperAdmin = null;
    let finalAssignedDeviceId = assignedDeviceId;

    // =========================================================
    // 🧠 CASE 1 → COMPANY ADMIN DEVICE ASSIGN
    // =========================================================
    if (isCompanyAdmin && assignedDeviceId) {
      deviceOwnerSuperAdmin = await User.findOne({
        role: "superadmin",
        "PBXDevices.deviceId": assignedDeviceId,
      });

      if (!deviceOwnerSuperAdmin) {
        return res.status(400).json({
          error: "Device not found under any SuperAdmin.",
        });
      }

      selectedDevice =
        deviceOwnerSuperAdmin.PBXDevices.find(
          (d) =>
            d.deviceId.toString() ===
            assignedDeviceId.toString()
        );
    }

    // =========================================================
    // 🧠 CASE 2 → USER (AGENT) DEVICE ASSIGN
    // =========================================================
    if (isAgentUser && extensionNumber) {
      if (assignedDeviceId) {
        // Device explicitly provided — look it up directly
        deviceOwnerSuperAdmin = await User.findOne({
          role: "superadmin",
          "PBXDevices.deviceId": assignedDeviceId,
        });
        if (!deviceOwnerSuperAdmin) {
          return res.status(400).json({ error: "Device not found under any SuperAdmin." });
        }
        selectedDevice = deviceOwnerSuperAdmin.PBXDevices.find(
          (d) => d.deviceId.toString() === assignedDeviceId.toString()
        );
        finalAssignedDeviceId = assignedDeviceId;
      } else {
        // No device in request — use the agent's own pool device for this number,
        // else fall back to company admin's device
        const ownEntry = (user.assignedExtensions || []).find(
          (e) => String(e.extensionNumber).trim() === String(extensionNumber).trim() && e.assignedDeviceId
        );
        if (ownEntry) {
          finalAssignedDeviceId = ownEntry.assignedDeviceId;
        } else {
          const companyAdmin = await User.findById(user.createdByWhichCompanyAdmin);
          if (!companyAdmin) {
            return res.status(400).json({ error: "Company Admin not found for this user." });
          }
          if (!companyAdmin.PBXDetails?.assignedDeviceId) {
            return res.status(400).json({ error: "No PBX device assigned to this Company Admin." });
          }
          finalAssignedDeviceId = companyAdmin.PBXDetails.assignedDeviceId;
        }
        deviceOwnerSuperAdmin = await User.findOne({
          role: "superadmin",
          "PBXDevices.deviceId": finalAssignedDeviceId,
        });
        if (!deviceOwnerSuperAdmin) {
          return res.status(400).json({ error: "Device not found under SuperAdmin." });
        }
        selectedDevice = deviceOwnerSuperAdmin.PBXDevices.find(
          (d) => d.deviceId.toString() === finalAssignedDeviceId.toString()
        );
      }
    }

    // =========================================================
    // ❌ DEVICE VALIDATION
    // =========================================================
    if (selectedDevice && !selectedDevice.isActive) {
      return res.status(400).json({
        error: "Selected PBX device is inactive.",
      });
    }

    // =========================================================
    // 📧 EMAIL CHANGE LOGIC (UNCHANGED)
    // =========================================================
    let emailVerificationSent = false;

    if (
      newEmail &&
      newEmail.trim() !== "" &&
      newEmail !== user.email
    ) {
      const existingUser = await User.findOne({
        email: newEmail,
        _id: { $ne: userId },
      });

      if (existingUser) {
        return res.status(400).json({
          error:
            "This email address is already in use.",
        });
      }

      const emailChangeToken =
        crypto.randomBytes(32).toString("hex");

      user.pendingEmailChange = {
        newEmail,
        token: emailChangeToken,
        createdAt: new Date(),
      };

      const verificationLink = `${FRONTEND_URL}/verify-email-change?token=${emailChangeToken}`;

      await sendEmailChangeVerification(
        newEmail,
        user.email,
        `${user.firstname || ""} ${user.lastname || ""
          }`.trim() || user.email,
        user._id.toString(),
        verificationLink
      );

      emailVerificationSent = true;
    }

    // =========================================================
    // 📦 UPDATE OBJECT
    // =========================================================
    const updateData = {};

    // 🆕 PBX DETAILS ASSIGN
    if (selectedDevice) {
      // ===============================================
      // 🚫 CHECK DUPLICATE EXTENSION NUMBER
      // ===============================================

      if (PBX_EXTENSION_NUMBER) {
        const conflict = await findExtensionConflict({
          userId,
          extensionNumber: PBX_EXTENSION_NUMBER,
          deviceId: finalAssignedDeviceId,
        });
        if (conflict) {
          return res.status(400).json({ error: conflict.message });
        }
      }

      // ===============================================
      // 🚫 CHECK DUPLICATE TELEPHONE NUMBER
      // ===============================================

      if (PBX_TELEPHONE) {
        const existingTelephoneUser = await User.findOne({
          _id: { $ne: userId }, // exclude current user
          role: { $in: ["companyAdmin", "user"] },
          "PBXDetails.PBX_TELEPHONE": PBX_TELEPHONE,
        });



        if (existingTelephoneUser) {

          const fullName = `${existingTelephoneUser.firstname} ${existingTelephoneUser.lastname}`.trim();

          const userRole = existingTelephoneUser.role === "companyAdmin" ? "Company Admin" : "User";

          return res.status(400).json({
            error: `Telephone ${PBX_TELEPHONE} is already used by ${fullName} (${userRole}).`,
          });
        }
      }

      updateData.PBXDetails = {
        PBX_BASE_URL:
          selectedDevice.PBX_BASE_URL,
        PBX_USERNAME:
          selectedDevice.PBX_USERNAME,
        PBX_PASSWORD:
          selectedDevice.PBX_PASSWORD,
        PBX_SDK_ACCESS_ID:
          selectedDevice.PBX_SDK_ACCESS_ID,
        PBX_SDK_ACCESS_KEY:
          selectedDevice.PBX_SDK_ACCESS_KEY,
        PBX_USER_AGENT:
          selectedDevice.PBX_USER_AGENT,

        assignedDeviceId:
          finalAssignedDeviceId,

        PBX_EXTENSION_NUMBER,
        PBX_EXTENSION_ID,
        PBX_SIP_SECRET,
        PBX_TELEPHONE,
      };
      updateData.extensionStatus = true; // auto-activate if device assigned
    }

    if (status !== undefined)
      updateData.extensionStatus = status === true || status === "active" || status === "Active";
    // isActivating ? true : false;

    // ✏️ COMPANY NAME UPDATE
    if (companyName !== undefined && companyName !== null && companyName.trim() !== "") {
      updateData["userInfo.companyName"] = companyName.trim();
    }

    if (firstname !== undefined && firstname !== null && firstname.trim() !== "")
      updateData.firstname = firstname.trim();
    if (lastname !== undefined && lastname !== null)
      updateData.lastname = (lastname || "").trim();

    if (user.pendingEmailChange) {
      updateData.pendingEmailChange =
        user.pendingEmailChange;
    }

    // =========================================================
    // 💾 DB UPDATE
    // =========================================================
    const updatedUser =
      await User.findByIdAndUpdate(
        userId,
        { $set: updateData },
        { new: true }
      ).select(
        "_id firstname lastname email extensionNumber telephone extensionStatus PBXDetails"
      );

    return res.status(200).json({
      status: "success",
      message:
        "User / Company Admin updated successfully",
      emailVerificationSent,
      updatedUser,
    });
  } catch (error) {
    res.status(500).json({ error: friendlyMongoError(error) });
  }
};

exports.verifyEmailChange = async (req, res) => {
  try {
    const { token } = req.body;

    if (!token) {
      return res.status(400).json({
        status: "error",
        message: "Verification token is required",
      });
    }

    // Find user with matching token
    const user = await User.findOne({
      "pendingEmailChange.token": token,
    });

    if (!user) {
      return res.status(400).json({
        status: "error",
        message: "Invalid or expired verification token",
      });
    }

    // Check if token is expired (optional: 24 hour expiry)
    const tokenAge = new Date() - new Date(user.pendingEmailChange.createdAt);
    const twentyFourHours = 24 * 60 * 60 * 1000;

    if (tokenAge > twentyFourHours) {
      user.pendingEmailChange = undefined;
      await user.save();
      return res.status(400).json({
        status: "error",
        message:
          "Verification token has expired. Please request a new email change.",
      });
    }

    // Update email and clear pending change
    const oldEmail = user.email;
    const newEmail = user.pendingEmailChange.newEmail;

    user.email = newEmail;
    user.pendingEmailChange = undefined;
    await user.save();

    res.status(200).json({
      status: "success",
      message: "Email verified and updated successfully",
      data: {
        userId: user._id,
        newEmail: user.email,
      },
    });
  } catch (error) {
    res.status(500).json({
      status: "error",
      message: "Internal Server Error",
    });
  }
};

exports.updateMultipleYeastarUsersBySuperAdmin = async (req, res) => {
  try {
    const superAdminId = req.user._id;
    const { users = [] } = req.body;

    // 1️⃣ Super Admin Check
    const superAdmin = await User.findById(superAdminId);

    if (!superAdmin || superAdmin.role !== "superadmin") {
      return res.status(403).json({
        success: false,
        message: "Only Super Admin can perform this action.",
      });
    }

    if (!users.length) {
      return res.status(400).json({
        success: false,
        message: "Users array is required.",
      });
    }

    const updatedUsers = [];

    // =========================================================
    // 🧠 STEP 1 — Group users by deviceId
    // =========================================================
    const deviceUserMap = {};

    for (const u of users) {
      if (!deviceUserMap[u.deviceId]) {
        deviceUserMap[u.deviceId] = [];
      }
      deviceUserMap[u.deviceId].push(u);
    }

    // =========================================================
    // 🧠 STEP 2 — Loop each device
    // =========================================================
    for (const deviceId in deviceUserMap) {

      // 2️⃣ Find Device From SuperAdmin
      const device = superAdmin.PBXDevices.find(
        (d) => d.deviceId.toString() === deviceId.toString()
      );

      if (!device) {
        deviceUserMap[deviceId].forEach((u) => {
          updatedUsers.push({
            userId: u.userId,
            status: "failed",
            reason: "Device not found",
          });
        });
        continue;
      }

      // =========================================================
      // 🔐 STEP 3 — Generate Token ONCE per device
      // =========================================================
      let token;

      try {
        token = await getDeviceToken(deviceId, "pbx");
      } catch (err) {
        deviceUserMap[deviceId].forEach((u) => {
          updatedUsers.push({
            userId: u.userId,
            status: "failed",
            reason: "PBX authentication failed",
          });
        });
        continue;
      }

      // =========================================================
      // 🧠 STEP 4 — Loop Users of this device
      // =========================================================
      for (const u of deviceUserMap[deviceId]) {

        const {
          userId,
          PBX_EXTENSION_NUMBER,
          PBX_EXTENSION_ID,
          PBX_SIP_SECRET,
          PBX_TELEPHONE,
        } = u;

        // 4️⃣ Find Target User
        const targetUser = await User.findById(userId);
        if (!targetUser) {
          updatedUsers.push({
            userId,
            status: "failed",
            reason: "User not found",
          });
          continue;
        }

        if (PBX_EXTENSION_NUMBER) {
          const extConflict = await findExtensionConflict({
            userId,
            extensionNumber: PBX_EXTENSION_NUMBER,
            deviceId,
          });
          if (extConflict) {
            updatedUsers.push({
              userId,
              status: "failed",
              reason: extConflict.message,
            });
            continue;
          }
        }

        // =====================================================
        // 💾 STEP 7 — Assign PBX Details
        // =====================================================
        if (!targetUser.PBXDetails) {
          targetUser.PBXDetails = {};
        }

        targetUser.PBXDetails.PBX_BASE_URL = device.PBX_BASE_URL;
        targetUser.PBXDetails.PBX_USERNAME = device.PBX_USERNAME;
        targetUser.PBXDetails.PBX_PASSWORD = device.PBX_PASSWORD;
        targetUser.PBXDetails.PBX_SDK_ACCESS_ID = device.PBX_SDK_ACCESS_ID;
        targetUser.PBXDetails.PBX_SDK_ACCESS_KEY = device.PBX_SDK_ACCESS_KEY;
        targetUser.PBXDetails.PBX_USER_AGENT = device.PBX_USER_AGENT;

        targetUser.PBXDetails.PBX_EXTENSION_NUMBER =
          PBX_EXTENSION_NUMBER;

        targetUser.PBXDetails.PBX_EXTENSION_ID =
          PBX_EXTENSION_ID;

        targetUser.PBXDetails.PBX_SIP_SECRET =
          PBX_SIP_SECRET;

        targetUser.PBXDetails.PBX_TELEPHONE =
          PBX_TELEPHONE;

        targetUser.PBXDetails.assignedDeviceId =
          deviceId;

        targetUser.extensionStatus = true;
        targetUser.yeastarProvisionStatus = "done";

        await targetUser.save();

        updatedUsers.push({
          userId,
          deviceId,
          extension: PBX_EXTENSION_NUMBER,
          status: "success",
        });
      }
    }

    // =========================================================
    // ✅ FINAL RESPONSE
    // =========================================================
    return res.status(200).json({
      success: true,
      message: "PBX assigned to multiple users successfully.",
      totalUpdated: updatedUsers.length,
      data: updatedUsers,
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      message: "Internal Server Error",
    });
  }
};

exports.addYeastarDeviceBySuperAdmin = async (req, res) => {
  try {
    const superAdminId = req.user._id;

    const {
      deviceName,
      PBX_BASE_URL,
      PBX_USERNAME,
      PBX_PASSWORD,
      PBX_SDK_ACCESS_ID,
      PBX_SDK_ACCESS_KEY,
      PBX_USER_AGENT,
      pbxType,
    } = req.body;


    // 1️⃣ Check Super Admin
    const superAdmin = await User.findById(superAdminId);

    if (!superAdmin || superAdmin.role !== "superadmin") {
      return res.status(403).json({
        success: false,
        message: "Only Super Admin can add devices.",
      });
    }

    // 2️⃣ 🔐 Validate PBX Credentials
    const cleanBase = PBX_BASE_URL.replace(/\/+$/, ""); // strip trailing slashes
    try {
      const pbxRes = await axios.post(
        `${cleanBase}/get_token`,
        { username: PBX_USERNAME, password: PBX_PASSWORD },
        {
          headers: { "Content-Type": "application/json", "User-Agent": PBX_USER_AGENT || "Voycell-App" },
          timeout: 10000,
          httpsAgent: pbxHttpsAgent,
        }
      );
      if (!pbxRes.data?.access_token) {
        return res.status(400).json({ success: false, message: `PBX login failed: ${JSON.stringify(pbxRes.data)}` });
      }
    } catch (err) {
      const detail = err.response?.data ? JSON.stringify(err.response.data) : err.message;
      return res.status(400).json({ success: false, message: `PBX connection error: ${detail}` });
    }

    // 3️⃣ 🔐 Validate SDK Credentials (only if provided)
    if (PBX_SDK_ACCESS_ID && PBX_SDK_ACCESS_KEY) {
      try {
        const sdkRes = await axios.post(
          `${cleanBase}/get_token`,
          { username: PBX_SDK_ACCESS_ID, password: PBX_SDK_ACCESS_KEY },
          {
            headers: { "Content-Type": "application/json" },
            timeout: 10000,
            httpsAgent: pbxHttpsAgent,
          }
        );
        if (!sdkRes.data?.access_token) {
          return res.status(400).json({ success: false, message: `SDK login failed: ${JSON.stringify(sdkRes.data)}` });
        }
      } catch (err) {
        const detail = err.response?.data ? JSON.stringify(err.response.data) : err.message;
        return res.status(400).json({ success: false, message: `SDK connection error: ${detail}` });
      }
    }

    // 4️⃣ Create deviceId AFTER validation
    const deviceId = new mongoose.Types.ObjectId();

    const newDevice = {
      deviceId,
      deviceName,
      PBX_BASE_URL,
      PBX_USERNAME,
      PBX_PASSWORD,
      PBX_SDK_ACCESS_ID,
      PBX_SDK_ACCESS_KEY,
      PBX_USER_AGENT,
      pbxType: pbxType || "cloud",
    };

    // 5️⃣ Save device
    superAdmin.PBXDevices.push(newDevice);
    await superAdmin.save();

    // 6️⃣ Generate & store tokens using service
    await getDeviceToken(deviceId, "pbx");
    await getDeviceToken(deviceId, "sdk");

    return res.status(200).json({
      success: true,
      message:
        "PBX device validated, added & tokens generated.",
      data: newDevice,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: "Internal Server Error",
    });
  }
};


exports.getAllYeastarDevicesBySuperAdmin = async (req, res) => {
  try {
    const superAdminId = req.user._id;

    const superAdmin = await User.findById(superAdminId);

    if (!superAdmin || superAdmin.role !== "superadmin") {
      return res.status(403).json({
        success: false,
        message: "Only Super Admin can view devices.",
      });
    }

    // ✅ Get all devices
    const devices = superAdmin.PBXDevices || [];

    // ✅ Map devices with assigned user count
    const devicesWithCounts = await Promise.all(
      devices.map(async (device) => {
        const assignedCount = await User.countDocuments({
          "PBXDetails.assignedDeviceId": device.deviceId,
        });

        return {
          ...device.toObject(),
          assignedUsersCount: assignedCount,
        };
      })
    );

    return res.status(200).json({
      success: true,
      totalDevices: devices.length,
      data: devicesWithCounts,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: "Internal Server Error",
    });
  }
};

exports.updateYeastarDeviceBySuperAdmin = async (req, res) => {
  try {
    const superAdminId = req.user._id;
    const { deviceId } = req.body;

    if (!deviceId) {
      return res.status(400).json({
        success: false,
        message: "deviceId is required.",
      });
    }

    // 1️⃣ Verify SuperAdmin
    const superAdmin = await User.findById(superAdminId);

    if (!superAdmin || superAdmin.role !== "superadmin") {
      return res.status(403).json({
        success: false,
        message: "Only Super Admin can update devices.",
      });
    }

    // 2️⃣ Find Device
    const device = superAdmin.PBXDevices.find(
      (d) => d.deviceId.toString() === deviceId.toString()
    );

    if (!device) {
      return res.status(404).json({
        success: false,
        message: "Device not found.",
      });
    }

    // 3️⃣ Allowed fields
    const allowedUpdates = [
      "deviceName",
      "PBX_BASE_URL",
      "PBX_USERNAME",
      "PBX_PASSWORD",
      "PBX_SDK_ACCESS_ID",
      "PBX_SDK_ACCESS_KEY",
      "PBX_USER_AGENT",
      "pbxType",
      "isActive",
    ];

    allowedUpdates.forEach((field) => {
      if (req.body[field] !== undefined) {
        device[field] = req.body[field];
      }
    });

    await superAdmin.save();

    // ======================================================
    // 🔥 4️⃣ CASCADE UPDATE → Assigned Users/Admins
    // ======================================================

    const updatePayload = {
      "PBXDetails.PBX_BASE_URL": device.PBX_BASE_URL,
      "PBXDetails.PBX_USERNAME": device.PBX_USERNAME,
      "PBXDetails.PBX_PASSWORD": device.PBX_PASSWORD,
      "PBXDetails.PBX_SDK_ACCESS_ID": device.PBX_SDK_ACCESS_ID,
      "PBXDetails.PBX_SDK_ACCESS_KEY": device.PBX_SDK_ACCESS_KEY,
      "PBXDetails.PBX_USER_AGENT": device.PBX_USER_AGENT,
    };

    // 🆕 If device inactive → disable all extensions
    if (device.isActive === false) {
      updatePayload["extensionStatus"] = false;
    }

    // Bulk update
    const result = await User.updateMany(
      { "PBXDetails.assignedDeviceId": deviceId },
      { $set: updatePayload }
    );

    // ======================================================

    return res.status(200).json({
      success: true,
      message:
        device.isActive === false
          ? "Device disabled & all assigned extensions deactivated."
          : "Device updated & synced to assigned users.",
      updatedDevice: device,
      affectedUsers: result.modifiedCount,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: "Internal Server Error",
    });
  }
};

exports.deleteYeastarDeviceBySuperAdmin = async (req, res) => {
  try {
    const superAdminId = req.user._id;
    const { deviceId } = req.body;

    if (!deviceId) {
      return res.status(400).json({
        success: false,
        message: "deviceId is required",
      });
    }

    // 1️⃣ Verify Super Admin
    const superAdmin = await User.findById(superAdminId);

    if (!superAdmin || superAdmin.role !== "superadmin") {
      return res.status(403).json({
        success: false,
        message: "Only Super Admin can delete devices.",
      });
    }

    // 2️⃣ Check device exists
    const deviceExists = superAdmin.PBXDevices.find(
      (d) => d.deviceId.toString() === deviceId.toString()
    );

    if (!deviceExists) {
      return res.status(404).json({
        success: false,
        message: "Device not found.",
      });
    }

    // 3️⃣ Remove device from SuperAdmin
    superAdmin.PBXDevices = superAdmin.PBXDevices.filter(
      (d) => d.deviceId.toString() !== deviceId.toString()
    );

    await superAdmin.save();

    // 4️⃣ Find all users + company admins assigned to this device
    const affectedUsers = await User.find({
      "PBXDetails.assignedDeviceId": deviceId,
    });

    // 5️⃣ Reset extension + device details
    for (const user of affectedUsers) {
      user.PBXDetails.assignedDeviceId = null;

      // Reset extension / provisioning data
      user.extensionNumber = null;
      user.yeastarExtensionId = null;
      user.sipSecret = null;

      user.extensionStatus = false;
      user.yeastarProvisionStatus = "pending";
      user.yeastarProvisionError = "";

      // Optional: Clear PBX credentials if stored per user
      user.PBXDetails.PBX_BASE_URL = "";
      user.PBXDetails.PBX_USERNAME = "";
      user.PBXDetails.PBX_PASSWORD = "";
      user.PBXDetails.PBX_SDK_ACCESS_ID = "";
      user.PBXDetails.PBX_SDK_ACCESS_KEY = "";
      user.PBXDetails.PBX_USER_AGENT = "";

      await user.save();
    }

    return res.status(200).json({
      status: "success",
      message: "Device deleted & all assigned users reset successfully.",
      affectedUsers: affectedUsers.length,
    });
  } catch (error) {
    res.status(500).json({
      status: "error",
      message: "Internal Server Error",
    });
  }
};

exports.getYeastarDeviceById = async (req, res) => {
  try {
    const superAdminId = req.user._id;
    const { deviceId } = req.body;

    if (!deviceId) {
      return res.status(400).json({
        success: false,
        message: "deviceId is required.",
      });
    }

    // ✅ Check Super Admin
    const superAdmin = await User.findById(superAdminId);

    if (!superAdmin || superAdmin.role !== "superadmin") {
      return res.status(403).json({
        success: false,
        message: "Only Super Admin can view devices.",
      });
    }

    // ✅ Find Device
    const device = superAdmin.PBXDevices.find(
      (d) => d.deviceId.toString() === deviceId
    );

    if (!device) {
      return res.status(404).json({
        success: false,
        message: "Device not found.",
      });
    }

    // ✅ Count Assigned Users
    const assignedUsersCount = await User.countDocuments({
      "PBXDetails.assignedDeviceId": deviceId,
    });

    // ✅ Response
    return res.status(200).json({
      success: true,
      data: {
        ...device.toObject(),
        assignedUsersCount, // 👈 Added count
      },
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      message: "Internal Server Error",
    });
  }
};
// ─── Get Company Billing Details (superAdmin) ─────────────────────────────────
exports.getCompanyBillingDetails = async (req, res) => {
  try {
    const { userId } = req.params;
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const skip = (page - 1) * limit;

    const user = await User.findById(userId)
      .select("firstname lastname email planStatus trialStartedAt trialEndsAt trialDurationDays stripeCustomerId createdAt")
      .lean();

    if (!user) return res.status(404).json({ success: false, message: "User not found" });

    // Sync Stripe invoices if user has a Stripe customer (handles local dev without webhooks)
    if (user.stripeCustomerId) {
      const stripeService = require("../../services/stripeService");
      try {
        const result = await stripeService.listInvoices(user.stripeCustomerId, 100);
        const sub = await Subscription.findOne({ userId }).sort({ createdAt: -1 });
        for (const si of result.data || []) {
          if (si.status === "draft") continue;
          const lineItem = si.lines?.data?.[0];
          const periodStart = lineItem?.period?.start
            ? new Date(lineItem.period.start * 1000)
            : (si.period_start ? new Date(si.period_start * 1000) : null);
          const periodEnd = lineItem?.period?.end
            ? new Date(lineItem.period.end * 1000)
            : (si.period_end ? new Date(si.period_end * 1000) : null);
          await Invoice.findOneAndUpdate(
            { stripeInvoiceId: si.id },
            {
              userId: user._id,
              subscriptionId: sub?._id || null,
              planId: sub?.planId || null,
              stripeInvoiceId: si.id,
              stripeCustomerId: user.stripeCustomerId,
              stripeChargeId: si.charge || null,
              invoiceNumber: si.number || null,
              amount: si.amount_due,
              amountPaid: si.amount_paid,
              currency: si.currency,
              status: si.status,
              invoicePdf: si.invoice_pdf || null,
              hostedInvoiceUrl: si.hosted_invoice_url || null,
              billingPeriodStart: periodStart,
              billingPeriodEnd: periodEnd,
              stripeCreatedAt: si.created ? new Date(si.created * 1000) : null,
            },
            { upsert: true, new: true }
          );
        }
      } catch (_) { }
    }

    const subscription = await Subscription.findOne({
      userId,
      status: { $in: ["trialing", "active", "paused", "cancelled"] },
    })
      .populate("planId", "name pricing")
      .sort({ createdAt: -1 })
      .lean();

    const [invoices, totalInvoices] = await Promise.all([
      Invoice.find({ userId })
        .populate("planId", "name")
        .sort({ stripeCreatedAt: -1, createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      Invoice.countDocuments({ userId }),
    ]);

    const mongoose = require("mongoose");
    const paidSummary = await Invoice.aggregate([
      { $match: { userId: new mongoose.Types.ObjectId(userId.toString()) } },
      { $group: { _id: null, totalPaid: { $sum: "$amountPaid" }, totalDue: { $sum: "$amount" } } },
    ]);

    res.json({
      success: true,
      user,
      subscription,
      invoices,
      totalInvoices,
      page,
      limit,
      totalPaid: paidSummary[0]?.totalPaid || 0,
      totalDue: paidSummary[0]?.totalDue || 0,
    });
  } catch (err) {
    console.error("getCompanyBillingDetails error:", err);
    res.status(500).json({ success: false, message: "Failed to fetch billing details" });
  }
};

// ─── Permanently Delete a Deactivated Company (SuperAdmin only) ───────────────
exports.deleteCompanyBySuperAdmin = async (req, res) => {
  try {
    const { userId } = req.body;

    if (!userId) {
      return res.status(400).json({ error: "userId is required" });
    }

    const company = await User.findById(userId);
    if (!company) {
      return res.status(404).json({ error: "Company not found" });
    }

    if (company.role !== "companyAdmin") {
      return res.status(400).json({ error: "Only company admins can be deleted this way" });
    }

    if (company.accountStatus === "active") {
      return res.status(400).json({ error: "Cannot delete an active company. Suspend it first." });
    }

    // Hard delete all agents of this company admin
    await User.deleteMany({ createdByWhichCompanyAdmin: userId });

    // Hard delete the company admin
    await User.findByIdAndDelete(userId);

    return res.status(200).json({
      status: "success",
      message: "Company and all associated agents permanently deleted",
    });
  } catch (error) {
    console.error("deleteCompanyBySuperAdmin error:", error);
    res.status(500).json({ error: "Internal Server Error" });
  }
};

// ─── Create Company Admin (SuperAdmin) ────────────────────────────────────────
exports.createCompanyAdmin = async (req, res) => {
  try {
    const {
      firstname, lastname, email, password, companyName,
      mobile, emailVerified, mobileVerified, isVerified,
    } = req.body;

    if (!firstname || !email || !password)
      return res.status(400).json({ error: "firstname, email, and password are required" });

    const existing = await User.findOne({ email: email.trim().toLowerCase() });
    if (existing)
      return res.status(409).json({ error: "An account with this email already exists" });

    // Fetch trial duration from superadmin config
    const superAdminCfg = await User.findOne({ role: "superadmin" }).select("trialDurationDays").lean();
    const trialDays = superAdminCfg?.trialDurationDays || 7;
    const trialStart = new Date();

    const userData = {
      firstname: firstname.trim(),
      lastname: (lastname || "").trim(),
      email: email.trim().toLowerCase(),
      password,
      role: "companyAdmin",
      isActive: true,
      planStatus: "trial",
      trialStartedAt: trialStart,
      trialEndsAt: new Date(trialStart.getTime() + trialDays * 24 * 60 * 60 * 1000),
      trialDurationDays: trialDays,
      signupMethod: "email",
      isVerified: !!isVerified,
      emailVerified: !!emailVerified,
    };

    if (companyName) userData["userInfo.companyName"] = companyName.trim();

    if (mobile?.number) {
      userData.phonenumbers = [{
        countryCode: mobile.countryCode || "",
        number: mobile.number.trim(),
        isVerified: !!mobileVerified,
      }];
    }

    const user = await User.create(userData);
    return res.status(201).json({
      success: true,
      message: "Company admin created successfully",
      user: { _id: user._id, email: user.email, firstname: user.firstname, lastname: user.lastname },
    });
  } catch (err) {
    console.error("createCompanyAdmin error:", err);
    res.status(500).json({ error: friendlyMongoError(err) });
  }
};

// ─── Create Agent (SuperAdmin) ────────────────────────────────────────────────
exports.deleteAgentBySuperAdmin = async (req, res) => {
  try {
    const { id } = req.params;
    const user = await User.findById(id);
    if (!user || user.role !== "user")
      return res.status(404).json({ error: "Agent not found" });
    await User.findByIdAndDelete(id);
    return res.status(200).json({ success: true, message: "Agent deleted successfully" });
  } catch (err) {
    console.error("deleteAgentBySuperAdmin error:", err);
    res.status(500).json({ error: err.message });
  }
};

exports.createAgentBySuperAdmin = async (req, res) => {
  try {
    const {
      firstname, lastname, email, password, companyAdminId,
      mobile, emailVerified, mobileVerified, isVerified,
    } = req.body;

    if (!email || !companyAdminId || !password)
      return res.status(400).json({ error: "email, password, and companyAdminId are required" });

    const companyAdmin = await User.findById(companyAdminId);
    if (!companyAdmin || companyAdmin.role !== "companyAdmin")
      return res.status(404).json({ error: "Company admin not found" });

    const existing = await User.findOne({ email: email.trim().toLowerCase() });
    if (existing)
      return res.status(409).json({ error: "An account with this email already exists" });

    const userData = {
      firstname: (firstname || "").trim(),
      lastname: (lastname || "").trim(),
      email: email.trim().toLowerCase(),
      password,
      role: "user",
      isActive: true,
      signupMethod: "email",
      createdByWhichCompanyAdmin: companyAdminId,
      isVerified: !!isVerified,
      emailVerified: !!emailVerified,
    };

    if (mobile?.number) {
      userData.phonenumbers = [{
        countryCode: mobile.countryCode || "",
        number: mobile.number.trim(),
        isVerified: !!mobileVerified,
      }];
    }

    const user = await User.create(userData);
    return res.status(201).json({
      success: true,
      message: "Agent created successfully",
      user: { _id: user._id, email: user.email, firstname: user.firstname },
    });
  } catch (err) {
    console.error("createAgentBySuperAdmin error:", err);
    res.status(500).json({ error: friendlyMongoError(err) });
  }
};

// ─── Reset User Password (SuperAdmin) ─────────────────────────────────────────
exports.resetUserPassword = async (req, res) => {
  try {
    const { userId, newPassword } = req.body;
    if (!userId || !newPassword)
      return res.status(400).json({ error: "userId and newPassword are required" });

    const user = await User.findById(userId);
    if (!user) return res.status(404).json({ error: "User not found" });

    user.password = newPassword;
    await user.save(); // pre-save hook hashes the password

    res.json({ success: true, message: "Password reset successfully" });
  } catch (err) {
    console.error("resetUserPassword error:", err);
    res.status(500).json({ error: friendlyMongoError(err) });
  }
};

// ─── Update Verification Flags (SuperAdmin) ───────────────────────────────────
exports.updateUserVerification = async (req, res) => {
  try {
    const { userId, isVerified, emailVerified, mobileVerified } = req.body;
    if (!userId) return res.status(400).json({ error: "userId is required" });

    const user = await User.findById(userId);
    if (!user) return res.status(404).json({ error: "User not found" });

    if (isVerified !== undefined) user.isVerified = !!isVerified;
    if (emailVerified !== undefined) user.emailVerified = !!emailVerified;

    if (mobileVerified !== undefined) {
      if (user.phonenumbers?.length > 0) {
        user.phonenumbers[0].isVerified = !!mobileVerified;
        user.markModified("phonenumbers");
      }
    }

    await user.save();
    res.json({ success: true, message: "Verification status updated" });
  } catch (err) {
    console.error("updateUserVerification error:", err);
    res.status(500).json({ error: friendlyMongoError(err) });
  }
};

// ─── Update Email / Mobile (SuperAdmin) ───────────────────────────────────────
exports.updateUserContact = async (req, res) => {
  try {
    const { userId, email, mobile, firstname, lastname, role } = req.body;
    if (!userId) return res.status(400).json({ error: "userId is required" });

    const user = await User.findById(userId);
    if (!user) return res.status(404).json({ error: "User not found" });

    if (firstname !== undefined) user.firstname = firstname.trim();
    if (lastname  !== undefined) user.lastname  = (lastname || "").trim();
    if (role && ["companyAdmin", "user"].includes(role)) user.role = role;

    if (email && email.trim().toLowerCase() !== user.email) {
      const dup = await User.findOne({ email: email.trim().toLowerCase(), _id: { $ne: userId } });
      if (dup) return res.status(409).json({ error: "Email already in use by another account" });
      user.email = email.trim().toLowerCase();
      user.emailVerified = false;
    }

    if (mobile?.number) {
      const entry = {
        countryCode: mobile.countryCode || "",
        number: mobile.number.trim(),
        isVerified: false,
      };
      if (user.phonenumbers?.length > 0) {
        user.phonenumbers[0] = entry;
      } else {
        user.phonenumbers = [entry];
      }
      user.markModified("phonenumbers");
    }

    await user.save();
    res.json({ success: true, message: "Profile updated successfully" });
  } catch (err) {
    console.error("updateUserContact error:", err);
    res.status(500).json({ error: friendlyMongoError(err) });
  }
};

exports.generateLoginLink = async (req, res) => {
  try {
    const { userId } = req.body;
    if (!userId) return res.status(400).json({ error: "userId is required" });

    const user = await User.findById(userId).select("_id email role").lean();
    if (!user) return res.status(404).json({ error: "User not found" });

    const token = crypto.randomBytes(32).toString("hex");
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 min

    await User.findByIdAndUpdate(userId, {
      magicLoginToken: token,
      magicLoginExpires: expiresAt,
    });

    const link = `${FRONTEND_URL}/link-login?token=${token}`;
    res.json({ status: "success", link });
  } catch (err) {
    console.error("generateLoginLink error:", err);
    res.status(500).json({ error: "Failed to generate login link" });
  }
};

// ── PUT /superAdmin/adjustBalance ─────────────────────────────────────────────
// Allows superadmin to set or adjust the credit balance of any company admin.
// Body: { userId, amount, mode }
//   mode "set"  → creditBalance = amount  (overwrite)
//   mode "add"  → creditBalance += amount (top-up)
//   mode "subtract" → creditBalance -= amount (deduct)
exports.adjustBalance = async (req, res) => {
  try {
    const { userId, amount, mode = "set", note = "" } = req.body;

    if (!userId) return res.status(400).json({ error: "userId is required" });
    if (amount === undefined || amount === null || isNaN(Number(amount))) {
      return res.status(400).json({ error: "amount must be a valid number" });
    }

    const numAmount = Number(amount);

    const user = await User.findById(userId).select("role creditBalance email firstname lastname").lean();
    if (!user) return res.status(404).json({ error: "User not found" });
    if (user.role !== "companyAdmin") return res.status(400).json({ error: "Target user must be a company admin" });

    let update;
    let newBalance;

    if (mode === "set") {
      update = { $set: { creditBalance: numAmount } };
      newBalance = numAmount;
    } else if (mode === "add") {
      update = { $inc: { creditBalance: numAmount } };
      newBalance = (user.creditBalance || 0) + numAmount;
    } else if (mode === "subtract") {
      update = { $inc: { creditBalance: -numAmount } };
      newBalance = (user.creditBalance || 0) - numAmount;
    } else {
      return res.status(400).json({ error: "mode must be 'set', 'add', or 'subtract'" });
    }

    await User.findByIdAndUpdate(userId, update);

    console.log(`[SuperAdmin Balance] ${mode} $${numAmount} for ${user.email} | old: $${user.creditBalance} | new: $${newBalance}${note ? ` | note: ${note}` : ""}`);

    res.json({
      success:     true,
      userId,
      email:       user.email,
      previousBalance: user.creditBalance || 0,
      newBalance,
      mode,
      amount:      numAmount,
    });
  } catch (err) {
    console.error("adjustBalance error:", err);
    res.status(500).json({ error: "Failed to adjust balance" });
  }
};

// ── GET /superAdmin/companies/:userId/extensions ──────────────────────────────
exports.getCompanyExtensions = async (req, res) => {
  try {
    const user = await User.findById(req.params.userId)
      .select("assignedExtensions firstname lastname email")
      .lean();
    if (!user) return res.status(404).json({ error: "User not found" });
    // Numbers only an agent holds (single-channel extensions moved off the admin), so the
    // superadmin can still see and change their "Charge for calls" setting
    const ownTels = new Set((user.assignedExtensions || []).map((e) => String(e.PBX_TELEPHONE || "").replace(/\D/g, "")));
    const agents = await User.find({ createdByWhichCompanyAdmin: user._id, role: "user" })
      .select("firstname lastname assignedExtensions").lean();
    const agentExtensions = [];
    for (const a of agents) {
      for (const e of a.assignedExtensions || []) {
        const tel = String(e.PBX_TELEPHONE || "").replace(/\D/g, "");
        if (!tel || ownTels.has(tel)) continue;
        agentExtensions.push({
          extensionNumber: e.extensionNumber, PBX_TELEPHONE: e.PBX_TELEPHONE, chargeCalls: e.chargeCalls !== false,
          agentId: a._id, agentName: `${a.firstname || ""} ${a.lastname || ""}`.trim(),
        });
      }
    }
    res.json({ extensions: user.assignedExtensions || [], agentExtensions });
  } catch (err) {
    console.error("getCompanyExtensions error:", err);
    res.status(500).json({ error: "Failed to fetch extensions" });
  }
};

// ── PUT /superAdmin/companies/:userId/call-charges ────────────────────────────
// Turns "Charge for calls" on/off for one number on every entry in the company
// (the admin's and any agent's), e.g. for a number an agent holds.
exports.setCompanyCallCharges = async (req, res) => {
  try {
    const { PBX_TELEPHONE, chargeCalls } = req.body || {};
    if (typeof chargeCalls !== "boolean") return res.status(400).json({ error: "chargeCalls must be true or false" });
    const tel = PBX_TELEPHONE == null ? "" : String(PBX_TELEPHONE).trim();
    if (!tel) return res.status(400).json({ error: "PBX_TELEPHONE is required" });
    const admin = await User.findOne({ _id: req.params.userId, role: "companyAdmin" }).select("_id").lean();
    if (!admin) return res.status(404).json({ error: "Company not found" });
    const r = await User.updateMany(
      { $or: [{ _id: admin._id }, { createdByWhichCompanyAdmin: admin._id }], "assignedExtensions.PBX_TELEPHONE": tel },
      { $set: { "assignedExtensions.$[x].chargeCalls": chargeCalls } },
      { arrayFilters: [{ "x.PBX_TELEPHONE": tel }] }
    );
    if (!r.matchedCount) return res.status(404).json({ error: "Number not found in this company" });
    res.json({ success: true, PBX_TELEPHONE: tel, chargeCalls });
  } catch (err) {
    console.error("setCompanyCallCharges error:", err);
    res.status(500).json({ error: "Failed to update call charges" });
  }
};

// ── PUT /superAdmin/companies/:userId/extensions ──────────────────────────────
exports.setCompanyExtensions = async (req, res) => {
  try {
    const { extensions } = req.body;
    if (!Array.isArray(extensions)) {
      return res.status(400).json({ error: "extensions must be an array" });
    }
    // Keep the original "added" date for existing extensions; stamp new ones with now
    const before = await User.findById(req.params.userId).select("assignedExtensions PBXDetails").lean();
    const prevAdded = new Map(
      (before?.assignedExtensions || []).map((e) => [String(e.PBX_TELEPHONE), e.addedAt || null])
    );
    const prevByTel = new Map(
      (before?.assignedExtensions || []).map((e) => [String(e.PBX_TELEPHONE), e])
    );
    // Trim once: the same list is validated and saved
    const incoming = extensions
      .map((e) => ({
        ...e,
        extensionNumber: e.extensionNumber == null ? "" : String(e.extensionNumber).trim(),
        PBX_TELEPHONE:   e.PBX_TELEPHONE   == null ? "" : String(e.PBX_TELEPHONE).trim(),
      }))
      .filter((e) => e.extensionNumber && e.PBX_TELEPHONE);
    const extError = await validateExtensionList({
      userId: req.params.userId,
      extensions: incoming,
    });
    if (extError) return res.status(400).json({ error: extError });
    const cleaned = incoming
      .map((e) => ({
        extensionNumber:  String(e.extensionNumber).trim(),
        PBX_TELEPHONE:    String(e.PBX_TELEPHONE).trim(),
        PBX_BASE_URL:     e.PBX_BASE_URL     ? String(e.PBX_BASE_URL).trim()     : null,
        assignedDeviceId: e.assignedDeviceId  ? e.assignedDeviceId                : null,
        pbxType:          e.pbxType === "local" ? "local" : "cloud",
        channels:         typeof e.channels === "number" ? e.channels : 1,
        nickname:         e.nickname          ? String(e.nickname).trim()          : null,
        monthlyPrice:     Number(e.monthlyPrice) >= 0 ? Number(e.monthlyPrice) : 0,
        perMinuteRate:    Number(e.perMinuteRate) >= 0 ? Number(e.perMinuteRate) : 0,
        // "Charge for calls": keep the saved value when a caller doesn't send the field
        chargeCalls:      typeof e.chargeCalls === "boolean"
                            ? e.chargeCalls
                            : prevByTel.get(String(e.PBX_TELEPHONE).trim())?.chargeCalls !== false,
        addedAt:          prevAdded.has(String(e.PBX_TELEPHONE).trim())
                            ? prevAdded.get(String(e.PBX_TELEPHONE).trim())
                            : new Date(),
        initialChargeAt:     prevByTel.get(String(e.PBX_TELEPHONE).trim())?.initialChargeAt || null,
        initialChargeAmount: prevByTel.get(String(e.PBX_TELEPHONE).trim())?.initialChargeAmount || 0,
        ...(e.inAdminPool === false ? { inAdminPool: false } : {}),
        ...(e.enabled === false ? { enabled: false } : {}),
      }));

    // One number = one "Charge for calls" choice (billing decides by number)
    const tickByTel = new Map();
    for (const e of cleaned) {
      const tel = e.PBX_TELEPHONE.replace(/\D/g, "");
      if (tickByTel.has(tel) && tickByTel.get(tel).chargeCalls !== e.chargeCalls) {
        return res.status(400).json({
          error: `Extensions ${tickByTel.get(tel).extensionNumber} and ${e.extensionNumber} use the same number, so "Charge for calls" must be the same on both.`,
        });
      }
      tickByTel.set(tel, e);
    }

    // ── Charge: activation + first month ─────────────────────────────────────
    // Whenever superadmin ticks "Charge" on a number (new or existing), charge it — the tick
    // is explicit. The form labels it "Charge again" when the number was charged before.
    // Activation = monthly price for now.
    const chargeTels = new Set(
      extensions
        .filter((e) => e.chargeOnAdd === true && e.PBX_TELEPHONE)
        .map((e) => String(e.PBX_TELEPHONE).trim())
    );
    const toCharge = cleaned.filter((e) => chargeTels.has(e.PBX_TELEPHONE) && e.monthlyPrice > 0);
    const chargeTotal = Number(toCharge.reduce((sum, e) => sum + e.monthlyPrice * 2, 0).toFixed(2));
    // TEMP DEBUG (local only) — remove after the charge investigation
    if (!process.env.AWS_LAMBDA_FUNCTION_NAME) {
      try {
        require("fs").appendFileSync("/private/tmp/claude-501/-Users-developer-Documents-GitHub-voycellcallcenter/1a1708e2-90a5-4164-8a62-f68127d18602/scratchpad/ext-debug.log",
          JSON.stringify({
            at: new Date().toISOString(), userId: req.params.userId,
            received: extensions.map((e) => ({ ext: e.extensionNumber, tel: e.PBX_TELEPHONE, monthlyPrice: e.monthlyPrice, chargeOnAdd: e.chargeOnAdd,
              prevCharged: !!prevByTel.get(String(e.PBX_TELEPHONE || "").trim())?.initialChargeAt })),
            toCharge: toCharge.map((e) => e.PBX_TELEPHONE), chargeTotal,
          }) + "\n");
      } catch (_) { /* debug only */ }
    }
    let chargeMethod = null; // "credits" | "card"
    if (chargeTotal > 0) {
      // Credits first when they cover the full amount, else the saved card. Always invoiced.
      const { chargeCreditsOrCard } = require("../creditsController");
      const nums = toCharge.map((e) => `+${e.PBX_TELEPHONE}`).join(", ");
      const pay = await chargeCreditsOrCard(
        req.params.userId,
        chargeTotal,
        `Number activation + first month: ${nums}`,
        { label: "NUMBER_ACTIVATION", invoiceType: "Number Activation" }
      );
      // TEMP DEBUG (local only) — remove after the charge investigation
      if (!process.env.AWS_LAMBDA_FUNCTION_NAME) {
        try {
          require("fs").appendFileSync("/private/tmp/claude-501/-Users-developer-Documents-GitHub-voycellcallcenter/1a1708e2-90a5-4164-8a62-f68127d18602/scratchpad/ext-debug.log",
            JSON.stringify({ at: new Date().toISOString(), payResult: pay }) + "\n");
        } catch (_) { /* debug only */ }
      }
      if (!pay.paid) {
        const bal = (await User.findById(req.params.userId).select("creditBalance").lean())?.creditBalance || 0;
        return res.status(402).json({
          error: `Could not charge $${chargeTotal.toFixed(2)} for activation + first month. Credits $${bal.toFixed(2)} are not enough and card payment failed: ${pay.reason}. Extensions were not saved.`,
        });
      }
      chargeMethod = pay.method;
      const DIDTransaction = require("../../models/DIDTransaction");
      const now = new Date();
      for (const e of toCharge) {
        const amount = Number((e.monthlyPrice * 2).toFixed(2));
        e.initialChargeAt = now;
        e.initialChargeAmount = amount;
        await DIDTransaction.create({
          userId:      req.params.userId,
          type:        "number_purchase",
          amount,
          description: `Number +${e.PBX_TELEPHONE} added by admin: activation $${e.monthlyPrice.toFixed(2)} + first month $${e.monthlyPrice.toFixed(2)} (paid by ${chargeMethod === "card" ? "card" : "credits"})`,
          number:      e.PBX_TELEPHONE,
          status:      "completed",
          invoiceId:   pay.invoiceId || null,
        });
      }
    }

    // Find which extensions are being removed (track both extensionNumber and PBX_TELEPHONE)
    const existing = await User.findById(req.params.userId).select("assignedExtensions");
    const existingExts = existing?.assignedExtensions || [];
    const newNums = new Set(cleaned.map((e) => String(e.extensionNumber)));
    const removedExts = existingExts.filter((e) => !newNums.has(String(e.extensionNumber)));
    const removedNums = removedExts.map((e) => String(e.extensionNumber));
    const removedTels = removedExts.map((e) => String(e.PBX_TELEPHONE)).filter(Boolean);

    // The main extension (PBXDetails) follows its pool entry to that entry's device, so one
    // user never holds the same number on two devices. Saved together with the pool.
    const pbxSet = {};
    const pbx = before?.PBXDetails;
    const pbxEntry = pbx?.PBX_EXTENSION_NUMBER
      ? cleaned.find((e) => e.extensionNumber === String(pbx.PBX_EXTENSION_NUMBER).trim())
      : null;
    if (pbxEntry?.assignedDeviceId && String(pbx.assignedDeviceId) !== String(pbxEntry.assignedDeviceId)) {
      const deviceOwner = await User.findOne(
        { role: "superadmin", "PBXDevices.deviceId": pbxEntry.assignedDeviceId },
        { PBXDevices: 1 }
      ).lean();
      const device = (deviceOwner?.PBXDevices || []).find(
        (d) => String(d.deviceId) === String(pbxEntry.assignedDeviceId)
      );
      if (device) {
        pbxSet["PBXDetails.assignedDeviceId"]   = device.deviceId;
        pbxSet["PBXDetails.PBX_BASE_URL"]       = device.PBX_BASE_URL;
        pbxSet["PBXDetails.PBX_USERNAME"]       = device.PBX_USERNAME;
        pbxSet["PBXDetails.PBX_PASSWORD"]       = device.PBX_PASSWORD;
        pbxSet["PBXDetails.PBX_SDK_ACCESS_ID"]  = device.PBX_SDK_ACCESS_ID;
        pbxSet["PBXDetails.PBX_SDK_ACCESS_KEY"] = device.PBX_SDK_ACCESS_KEY;
        pbxSet["PBXDetails.PBX_USER_AGENT"]     = device.PBX_USER_AGENT;
      }
    }

    const user = await User.findByIdAndUpdate(
      req.params.userId,
      { $set: { assignedExtensions: cleaned, ...pbxSet } },
      { new: true, select: "assignedExtensions" }
    );
    if (!user) return res.status(404).json({ error: "User not found" });

    // Agents holding a copy of the same number follow the superadmin's prices and "Charge for calls"
    const chargeOps = cleaned.map((e) => ({
      updateMany: {
        filter: { createdByWhichCompanyAdmin: req.params.userId, "assignedExtensions.PBX_TELEPHONE": e.PBX_TELEPHONE },
        update: { $set: {
          "assignedExtensions.$[x].chargeCalls":   e.chargeCalls,
          "assignedExtensions.$[x].perMinuteRate": e.perMinuteRate,
          "assignedExtensions.$[x].monthlyPrice":  e.monthlyPrice,
        } },
        arrayFilters: [{ "x.PBX_TELEPHONE": e.PBX_TELEPHONE }],
      },
    }));
    if (chargeOps.length) await User.bulkWrite(chargeOps);

    // Cascade removal to all agents belonging to this company
    if (removedNums.length > 0) {
      // Pull from assignedExtensions and assignedCallerNumbers
      await User.updateMany(
        { createdByWhichCompanyAdmin: req.params.userId },
        {
          $pull: {
            assignedExtensions:    { extensionNumber: { $in: removedNums } },
            assignedCallerNumbers: { $in: removedTels },
          },
        }
      );
      // Clear primary extension fields on agents whose primary telephone was one of the removed ones
      if (removedTels.length > 0) {
        await User.updateMany(
          {
            createdByWhichCompanyAdmin: req.params.userId,
            $or: [
              { telephone:                   { $in: removedTels } },
              { "PBXDetails.PBX_TELEPHONE":  { $in: removedTels } },
            ],
          },
          {
            $set: {
              telephone:                          "",
              extensionNumber:                    "",
              assignedDeviceId:                   null,
              extensionStatus:                    false,
              "PBXDetails.PBX_TELEPHONE":         "",
              "PBXDetails.PBX_EXTENSION_NUMBER":  "",
              "PBXDetails.assignedDeviceId":      null,
            },
          }
        );
      }
    }

    // Create / drop renewal records for added / removed numbers and book their schedules
    await require("../../services/numberRenewalService").refreshCompanyRenewals(req.params.userId);

    res.json({ extensions: user.assignedExtensions, charged: chargeTotal, chargeMethod });
  } catch (err) {
    console.error("setCompanyExtensions error:", err);
    res.status(500).json({ error: "Failed to update extensions" });
  }
};

// ── PUT /superAdmin/companies/:userId/caller-preferences ─────────────────────
// Sets defaultCallerNumber and askBeforeDialing for a company admin or agent.
exports.setCallerPreferences = async (req, res) => {
  try {
    const { defaultCallerNumber, askBeforeDialing } = req.body;
    const update = {};
    if (defaultCallerNumber !== undefined) update.defaultCallerNumber = defaultCallerNumber || null;
    if (askBeforeDialing    !== undefined) update.askBeforeDialing    = !!askBeforeDialing;

    const user = await User.findByIdAndUpdate(
      req.params.userId,
      { $set: update },
      { new: true, select: "defaultCallerNumber askBeforeDialing" }
    );
    if (!user) return res.status(404).json({ error: "User not found" });
    res.json({ defaultCallerNumber: user.defaultCallerNumber, askBeforeDialing: user.askBeforeDialing });
  } catch (err) {
    console.error("setCallerPreferences error:", err);
    res.status(500).json({ error: "Failed to update caller preferences" });
  }
};

// PUT /superAdmin/companies/:userId/test-account
// Body: { isTestAccount: boolean }
// Internal test company: phone-number renewals are never charged (call charges still apply).
exports.setCompanyTestAccount = async (req, res) => {
  try {
    const { isTestAccount } = req.body;
    if (typeof isTestAccount !== "boolean") {
      return res.status(400).json({ error: "isTestAccount must be a boolean" });
    }
    const user = await User.findOneAndUpdate(
      { _id: req.params.userId, role: "companyAdmin" },
      { $set: { isTestAccount } },
      { new: true, select: "_id email isTestAccount" }
    );
    if (!user) return res.status(404).json({ error: "Company admin not found" });
    return res.json({ status: "success", isTestAccount: user.isTestAccount });
  } catch (err) {
    console.error("setCompanyTestAccount error:", err);
    return res.status(500).json({ error: "Failed to update test account setting" });
  }
};

// PATCH /superAdmin/companies/:userId/extension/:extensionNumber/toggle
// Body: { enabled: boolean }
exports.toggleCompanyExtensionEnabled = async (req, res) => {
  try {
    const { userId, extensionNumber } = req.params;
    const { enabled } = req.body;

    if (typeof enabled !== "boolean") {
      return res.status(400).json({ error: "enabled must be a boolean" });
    }

    const result = await User.findOneAndUpdate(
      { _id: userId },
      { $set: { "assignedExtensions.$[elem].enabled": enabled } },
      { arrayFilters: [{ "elem.extensionNumber": String(extensionNumber) }], new: true, select: "assignedExtensions" }
    );

    if (!result) {
      return res.status(404).json({ error: "Extension not found on user" });
    }

    // Cascade to all agents under this company admin who share the same extension.
    await User.updateMany(
      {
        createdByWhichCompanyAdmin: userId,
        role: "user",
        "assignedExtensions.extensionNumber": String(extensionNumber),
      },
      { $set: { "assignedExtensions.$[elem].enabled": enabled } },
      { arrayFilters: [{ "elem.extensionNumber": String(extensionNumber) }] }
    );

    return res.json({
      status: "success",
      message: enabled ? "Extension enabled" : "Extension disabled",
      extensions: result.assignedExtensions,
    });
  } catch (err) {
    console.error("toggleCompanyExtensionEnabled error:", err);
    return res.status(500).json({ error: "Failed to toggle extension" });
  }
};
