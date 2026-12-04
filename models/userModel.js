const { createHmac, randomBytes } = require("crypto");
const { Schema, model, mongoose } = require("mongoose");
const { createTokenforUser } = require("../services/authentication");
const FAQ = require("./faqModel");
const defaultFaqs = require("../utils/defaultFaqs");

const whatsappTemplateSchema = new Schema(
  {
    whatsappTemplate_id: {
      type: mongoose.Types.ObjectId,
      default: () => new mongoose.Types.ObjectId(),
    },
    whatsappTemplateTitle: String,
    whatsappTemplateMessage: String,
    whatsappTemplateIsFavourite: {
      type: Boolean,
      default: false,
    },
  },
  {
    timestamps: true,
    _id: false,
  }
);

const emailTemplateSchema = new Schema(
  {
    emailTemplate_id: {
      type: mongoose.Types.ObjectId,
      default: () => new mongoose.Types.ObjectId(),
    },
    emailTemplateTitle: String,
    emailTemplateSubject: String,
    emailTemplateBody: String,
    emailTemplateIsFavourite: {
      type: Boolean,
      default: false,
    },
  },
  {
    timestamps: true,
    _id: false,
  }
);

const userSchema = new Schema(
  {
    firstname: {
      type: String,
      // default: "Dummy Firstname",
    },
    lastname: {
      type: String,
      // default: "Dummy Lastname",
    },

    gender: {
      type: String,
      // default: "Dummy Lastname",
    },

    email: {
      type: String,
      unique: true,
      sparse: true,
      trim: true,
      // default: null, // ✅ makes sure null is used instead of ""
    },

    tags: [
      {
        _id: false,
        tag_id: {
          type: mongoose.Schema.Types.ObjectId,
          default: () => new mongoose.Types.ObjectId(),
        },
        tag: {
          type: String,
          default: "VoyCell",
        },
        emoji: {
          type: String, // URL to S3
          default: "🏷️",
        },
        order: {
          type: Number, // New field
        },
      },
    ],

    whatsappTemplates: {
      type: [whatsappTemplateSchema],
      default: () => [
        {
          whatsappTemplate_id: new mongoose.Types.ObjectId(),
          whatsappTemplateTitle: "Welcome Message",
          whatsappTemplateMessage:
            "Hey {{firstname}}! 👋 Welcome to our platform. Let me know if you need any help getting started.",
          whatsappTemplateIsFavourite: true,
        },
        {
          whatsappTemplate_id: new mongoose.Types.ObjectId(),
          whatsappTemplateTitle: "Follow-up",
          whatsappTemplateMessage:
            "Hi {{firstname}}, just checking in to see if you had a chance to review our last conversation.",
          whatsappTemplateIsFavourite: false,
        },
        {
          whatsappTemplate_id: new mongoose.Types.ObjectId(),
          whatsappTemplateTitle: "Meeting Reminder",
          whatsappTemplateMessage:
            "Reminder: Your meeting with us is scheduled. Let us know if you need to reschedule.",
          whatsappTemplateIsFavourite: false,
        },
        {
          whatsappTemplate_id: new mongoose.Types.ObjectId(),
          whatsappTemplateTitle: "Thank You",
          whatsappTemplateMessage:
            "Thanks a lot for your time today, {{firstname}}! 😊 Looking forward to staying in touch.",
          whatsappTemplateIsFavourite: true,
        },
        {
          whatsappTemplate_id: new mongoose.Types.ObjectId(),
          whatsappTemplateTitle: "Support Offer",
          whatsappTemplateMessage:
            "Hi {{firstname}}, if you have any questions or need assistance, feel free to reply to this message. We're here to help! 🙌",
          whatsappTemplateIsFavourite: false,
        },
      ],
    },

    emailTemplates: {
      type: [emailTemplateSchema],
      default: () => [
        {
          emailTemplate_id: new mongoose.Types.ObjectId(),
          emailTemplateTitle: "Welcome Email",
          emailTemplateSubject: "Welcome to Our Platform!",
          emailTemplateBody:
            "Hi {{firstname}},\n\nThank you for joining us! We're excited to have you on board.\n\nBest,\nTeam",
          emailTemplateIsFavourite: true,
        },
        {
          emailTemplate_id: new mongoose.Types.ObjectId(),
          emailTemplateTitle: "Follow-up Email",
          emailTemplateSubject: "Just checking in",
          emailTemplateBody:
            "Hi {{firstname}},\n\nI wanted to follow up on our last conversation. Let me know if you have any questions.\n\nRegards,\n{{senderName}}",
          emailTemplateIsFavourite: false,
        },
        {
          emailTemplate_id: new mongoose.Types.ObjectId(),
          emailTemplateTitle: "Meeting Reminder",
          emailTemplateSubject: "Upcoming Meeting Reminder",
          emailTemplateBody:
            "Hi {{firstname}},\n\nThis is a quick reminder for our meeting.\n\nThanks,\n{{senderName}}",
          emailTemplateIsFavourite: false,
        },
        {
          emailTemplate_id: new mongoose.Types.ObjectId(),
          emailTemplateTitle: "Thank You Email",
          emailTemplateSubject: "Thank You!",
          emailTemplateBody:
            "Hi {{firstname}},\n\nJust wanted to thank you for your time today. Looking forward to our next steps.\n\nCheers,\n{{senderName}}",
          emailTemplateIsFavourite: true,
        },
        {
          emailTemplate_id: new mongoose.Types.ObjectId(),
          emailTemplateTitle: "Feedback Request",
          emailTemplateSubject: "We'd love your feedback!",
          emailTemplateBody:
            "Hi {{firstname}},\n\nWe hope you're enjoying our service. We'd appreciate it if you could share your thoughts or suggestions.\n\nWarm regards,\nTeam",
          emailTemplateIsFavourite: false,
        },
      ],
    },

    emailVerificationToken: String,
    pendingEmailChange: {
      newEmail: String,
      token: String,
      createdAt: Date,
    },
    isVerified: {
      type: Boolean,
      default: false,
    },
    emailVerified: {
      type: Boolean,
      default: false,
    },

    signupMethod: {
      type: String,
      enum: ["email", "phoneNumber", "google", "apple", "linkedin"],
      default: "email", // or leave unset until signup
    },

    // 🔐 Login protection
    failedLoginAttempts: {
      type: Number,
      default: 0,
    },

    firstFailedLoginAt: {
      type: Date,
      default: null,
    },

    lockUntil: {
      type: Date,
      default: null,
    },

    unlockToken: { type: String, default: null },

    agentStatus: {
      type: String,
      enum: ["offline", "online", "busy"],
      default: "offline",
    },

    // Live agent presence (agent-status feature). Separate from the legacy agentStatus above.
    presence: {
      // available | offline | a company status key (see agentStatuses); validated in agentStatusService
      status: { type: String, default: "offline" },
      statusLabel: { type: String, default: null }, // snapshot of a company status name, used if it is deleted later
      statusColor: { type: String, default: null },
      statusSince: { type: Date },
      setBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
      offlineReason: { type: String, enum: ["manual", "manager", "auto", null], default: null },
      lastSeenAt: { type: Date },
      onCall: { type: Boolean, default: false },
      onCallSince: { type: Date },
    },

    currentCallId: {
      type: String,
      default: null,
    },

    activeSessionId: {
      type: String,
      default: null,
    },

    activeSessions: [
      {
        sessionId: { type: String, required: true },
        deviceId: { type: String, required: true },
        ip: String,
        userAgent: String,
        createdAt: { type: Date, default: Date.now }
      }
    ],

    magicLoginToken: {
      type: String,
      default: null,
    },

    magicLoginExpires: {
      type: Date,
      default: null,
    },

    role: {
      type: String,
      enum: ["user", "companyAdmin", "superadmin"], /// user here is calling agent, not modifying to prevent breaking stuff
      default: "user",
    },

    createdByWhichCompanyAdmin: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "companyAdmin", // reference to the company admin user who created this user
      default: null,
    },

    trialStart: { type: Date },
    trialEnd: { type: Date },

    // ─── Calling preference ───────────────────────────────────────────────────
    defaultCallerDID: { type: String, default: null }, // preferred outbound DID (null = use extension)

    // ─── Call Credits ─────────────────────────────────────────────────────────
    creditBalance: { type: Number, default: 0 },     // USD balance (dollars)
    balanceWarningSentAt: { type: Date, default: null },
    emailVerifiedAt: { type: Date, default: null },
    activationRemindersSent: { type: Number, default: 0 },
    nextActivationEmailAt:   { type: Date,   default: null },
    autoRecharge: {
      enabled:   { type: Boolean, default: false },
      threshold: { type: Number,  default: 5   },    // recharge when balance < threshold ($)
      amount:    { type: Number,  default: 100  },   // amount to top-up ($)
    },
    // Internal test company (set by superadmin): number renewals are never charged.
    // Call charges still apply.
    isTestAccount: { type: Boolean, default: false },

    // ─── Stripe / Plan fields ──────────────────────────────────────────────────
    stripeCustomerId: { type: String, default: null },
    planStatus: {
      type: String,
      enum: ["none", "trial", "active", "paused", "expired", "cancelled"],
      default: "none",
    },
    trialStartedAt: { type: Date, default: null },
    trialEndsAt: { type: Date, default: null },
    trialDurationDays: { type: Number, default: 7 },
    emailReminderDays: { type: [Number], default: [7, 3, 1] },
    activeBillingPeriods: { type: [String], default: ["monthly", "quarterly", "semiannual", "yearly"] },
    reminderEmailsSent: { type: [String], default: [] }, // e.g. ["trial_3", "premium_7"]

    // Setup guide dismissed (persisted so it survives cross-device logins)
    setupGuideDismissed: { type: Boolean, default: false },

    // Admin-controlled access pause (works for both trial and paid plans)
    accessPausedByAdmin: { type: Boolean, default: false },
    accessPausedAt: { type: Date, default: null },

    isActive: {
      type: Boolean,
      default: false, // user is inactive until login
    },

    accountStatus: {
      type: String,
      enum: ["active", "deactivated", "suspended"],
      default: "active",
    },

    lastSeen: { type: Date, default: null },

    extensionStatus: {
      type: Boolean,
      default: false,
    },

    autoTranscribeEnabled: {
      type: Boolean,
      default: false,
    },

    transcriptionEnabled: {
      type: Boolean,
      default: false,
    },

    // SUPER ADMIN → Device Level
    // 🔹 Multiple PBX Devices — Super Admin Only
    PBXDevices: [
      {
        deviceId: {
          type: mongoose.Schema.Types.ObjectId,
          default: () => new mongoose.Types.ObjectId(),
        },

        deviceName: String, // e.g. Head Office PBX

        PBX_BASE_URL: String,
        PBX_USERNAME: String,
        PBX_PASSWORD: String,
        PBX_SDK_ACCESS_ID: String,
        PBX_SDK_ACCESS_KEY: String,
        PBX_USER_AGENT: String,

        pbxType: {
          type: String,
          enum: ["local", "cloud"],
          default: "cloud",
        },

        isActive: {
          type: Boolean,
          default: true,
        },

        createdAt: {
          type: Date,
          default: Date.now,
        },
      },
    ],

    PBXDetails: {
      PBX_BASE_URL: String,
      PBX_USERNAME: String,
      PBX_PASSWORD: String,
      PBX_SDK_ACCESS_ID: String,
      PBX_SDK_ACCESS_KEY: String,
      PBX_USER_AGENT: String,
      PBX_EXTENSION_NUMBER: String,
      PBX_EXTENSION_ID: String,
      PBX_SIP_SECRET: String,
      PBX_TELEPHONE: String,
      assignedDeviceId: {
        type: mongoose.Schema.Types.ObjectId,
        default: null,
      },
    },

    userInfo: {
      helps: {
        type: [String],
        default: [],
      },
      goals: {
        type: String,
        default: "",
      },
      categories: {
        type: String,
        default: "",
      },
      employeeCount: {
        type: String,
        default: "",
      },
      companyName: {
        type: String,
        default: "",
      },
    },

    popupSettings: {
      themeColor: { type: String, default: "#2249AA" },
      popupHeading: { type: String, default: "📞 Request a Call Back" },
      headingColor: { type: String, default: "#2249AA" },
      floatingButtonColor: { type: String, default: "#2249AA" },
      popupText: {
        type: String,
        default:
          "Enter your phone number and we'll call you back in 30 seconds!",
      },
      calltoaction: { type: String, default: " Call Me" },
      phoneIconColor: { type: String, default: "black" }, // 'black' or 'white'
      // Add this near popupSettings in userSchema
      allowedOriginPopup: {
        type: [String], // ✅ multiple origins
        default: [],
      },
      allowedOriginContactForm: {
        type: [String], // ✅ multiple origins
        default: [],
      },
      restrictedUrls: {
        type: [String], // ✅ multiple URLs
        default: [],
      },
      fieldName: { type: String, default: "phone" },
      selectedExtensionNumber: { type: String, default: null },
    },

    extensionNumber: { type: String, default: null },
    yeastarExtensionId: { type: String, default: null }, // whatever PBX returns as id
    sipSecret: { type: String, default: null }, // store the extension secret if needed
    yeastarProvisionStatus: { type: String, default: "pending" }, // 'pending' | 'done' | 'failed'
    yeastarProvisionError: { type: String, default: "" },

    phonenumbers: [
      {
        countryCode: {
          type: String,
        },
        number: {
          type: String,
        },
        isVerified: { type: Boolean, default: false }, // ✅ ADD
        _id: false, // Use the number as the unique identifier
      },
    ],

    telephone: {
      type: String,
      default: "",
      trim: true,
    },

    // Superadmin-assigned extension/number pairs for company admins and agents.
    // Each entry can target a different PBX server (PBX_BASE_URL + assignedDeviceId).
    // If those are omitted, the user's primary PBXDetails config is used as fallback.
    assignedExtensions: [
      {
        extensionNumber:  { type: String }, // e.g. "1010"
        PBX_TELEPHONE:    { type: String }, // e.g. "971585990233"
        PBX_BASE_URL:     { type: String, default: null }, // PBX server for this extension (optional)
        assignedDeviceId: { type: String, required: true }, // deviceId string matching PBXDevices[].deviceId
        nickname:         { type: String, default: null }, // friendly label set by company admin
        pbxType:          { type: String, enum: ["local", "cloud"], default: "cloud" }, // local = on-premise device, cloud = hosted PBX
        channels:         { type: Number, default: 1 }, // max concurrent agents (cloud only; local always 1)
        monthlyPrice:     { type: Number, default: 0 }, // monthly charge shown to company admin (set by superadmin)
        addedAt:          { type: Date, default: null }, // when superadmin added this number to the company
        initialChargeAt:  { type: Date, default: null }, // when activation + first month was deducted (null = not charged)
        initialChargeAmount: { type: Number, default: 0 },
        perMinuteRate:    { type: Number, default: 0 }, // flat $/min for calls from this number; 0 = use destination rate table
        chargeCalls:      { type: Boolean, default: true }, // false = outgoing calls from this number are free (set by superadmin)
        inAdminPool:      { type: Boolean, default: true }, // false = admin removed themselves from this multi-channel ext
        enabled:          { type: Boolean, default: true }, // false = disabled by admin/superadmin; hidden from dialer
        _id: false,
      },
    ],

    // Custom labels for purchased DID numbers
    didLabels: [
      {
        number:   { type: String },
        nickname: { type: String },
        _id: false,
      },
    ],

    // Numbers this agent is allowed to call from (empty = unrestricted, all numbers available)
    assignedCallerNumbers: [{ type: String }],

    // Controls how numbers are shown in the dialer dropdown: 'number' | 'name' | 'name_number'
    showCallerName: { type: String, enum: ["number", "name", "name_number"], default: "number" },

    defaultCallerNumber: { type: String, default: null }, // preferred outbound telephone number
    askBeforeDialing:    { type: Boolean, default: false }, // prompt caller-selection before each external call

    otp: { type: String },
    otpExpiresAt: { type: Date },

    salt: {
      type: String,
      // required: true,
    },

    googleId: { type: String }, // ✅ Store Google user ID as String
    googleEmail: String,
    googleAccessToken: String,
    googleRefreshToken: String,
    googleConnected: {
      type: Boolean,
      default: false,
    },

    zoom: {
      isConnected: { type: Boolean, default: false },
      accountId: String,
      userId: String,
      email: String,

      accessToken: String,
      refreshToken: String,
      tokenExpiresAt: Date,
    },

    // whatsappWaba: {
    //   isConnected: { type: Boolean, default: false },
    //   wabaId: String,
    //   phoneNumberId: String,
    //   businessAccountId: String,
    //   accessToken: String,
    //   phoneNumber: String,

    //   templates: [
    //     {
    //       templateId: String,        // Meta template ID
    //       name: String,
    //       category: String,          // MARKETING, UTILITY
    //       language: String,          // en_US
    //       status: String,            // APPROVED, PENDING
    //       components: Array
    //     }
    //   ]
    // },

    externalApiKey: { type: String, index: true, sparse: true },
    externalCallbackUrl: { type: String, default: null },

    whatsappWaba: {
      isConnected: { type: Boolean, default: false },

      wabaId: String,
      phoneNumberId: String,
      businessAccountId: String,

      accessToken: String,
      tokenExpiresAt: Date,

      phoneNumber: String,
      displayName: String,
      qualityRating: Object,
      messagingLimit: String,
      businessVerificationStatus: String,
      accountReviewStatus: String,
      status: String,

      profile: {
        displayName: String,
        messageLimit: String,
        about: String,
        address: String,
        description: String,
        email: String,
        vertical: String,
        websites: [String],
        profilePictureUrl: String,
        profilePictureS3Url: String
      },

      lastTemplateSyncAt: { type: Date },

      webhook: {
        callbackUrl: String,
        verifyToken: String
      },

      chats: [
        {
          chatNumber: { type: String, index: true },

          lastIncomingTime: { type: Date },
          lastOutgoingTime: { type: Date },

          lastMessageTime: { type: Date },
          lastMessageDirection: {
            type: String,
            enum: ["incoming", "outgoing"]
          },

          firstIncomingMetaMessageId: { type: String },
          firstOutgoingMetaMessageId: { type: String },
          lastIncomingMetaMessageId: { type: String },
          lastOutgoingMetaMessageId: { type: String },
          unreadCount: { type: Number, default: 0 },
          lastReadAt: { type: Date, default: null },
        }
      ]

    },

    assignedWaba: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User", // reference to company admin
      default: null,
    },


    campaigns: [
      {
        campaignId: {
          type: mongoose.Schema.Types.ObjectId,
          default: () => new mongoose.Types.ObjectId(),
        },

        campaignName: String,

        templateId: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "WabaTemplate",
        },

        templateName: String,
        templateLanguage: String,

        groups: [String],

        numbers: {},

        messageRefs: [
          {
            metaMessageId: String,
            chatNumber: String,
            chatName: String,
          },
        ],

        failedRefs: [
          {
            chatNumber: String,
            chatName: String,
            error: String,
          },
        ],

        total: Number,
        status: {
          type: String,
          // default: "completed",
        },

        scheduledAt: {
          type: Date,
          default: null,
        },

        sentAt: {
          type: Date,
          default: null,
        },

        createdAt: {
          type: Date,
          default: Date.now,
        },
      },
    ],

    microsoftId: { type: String }, // ✅ Store Microsoft ID as String (not ObjectId)
    microsoftEmail: String,
    microsoftAccessToken: String,
    microsoftConnected: { type: Boolean, default: false },

    smtpId: {
      type: mongoose.Schema.Types.ObjectId,
      default: () => new mongoose.Types.ObjectId(),
    }, // SMTP ID can stay ObjectId
    smtpHost: { type: String },
    smtpPort: { type: Number },
    smtpUser: { type: String },
    smtpPass: { type: String },
    smtpSecure: { type: Boolean, default: true },
    smtpConnected: { type: Boolean, default: false },

    pipedrive: {
      isConnected: { type: Boolean, default: false },
      userId: String,
      companyId: Number,
      accessToken: String,
      refreshToken: String,
      tokenExpiresAt: Date
    },




    // zohoId: { type: String },
    // zohoEmail: { type: String },
    // zohoAccessToken: { type: String },
    // zohoRefreshToken: { type: String },
    // zohoConnected: { type: Boolean, default: false },

    meta: {
      isConnected: { type: Boolean, default: false },

      facebookUserId: { type: String },     // Meta user id
      accessToken: { type: String },        // short-lived
      longLivedToken: { type: String },     // long-lived
      tokenExpiresAt: { type: Date },

      adAccounts: [
        {
          adAccountId: String,
          name: String,
          currency: String
        }
      ],

      selectedAdAccountId: String,

      leadForms: [
        {
          formId: String,
          formName: String,
          pageId: String,
          pageName: String
        }
      ],

      selectedFormId: String,

      // Pages subscribed to receive webhook events
      subscribedPages: [
        {
          pageId: String,
          pageName: String,
          pageAccessToken: String,
          subscribedAt: { type: Date, default: Date.now }
        }
      ]
    },


    zoho: {
      isConnected: { type: Boolean, default: false },
      dc: { type: String },              // in | com | eu | au
      accountsUrl: { type: String },
      apiBaseUrl: { type: String },
      accessToken: { type: String },
      refreshToken: { type: String },
      userId: { type: String },      // ✅ REQUIRED
      timezone: { type: String },     // ✅ REQUIRED
    },

    hubspot: {
      accessToken: { type: String },
      refreshToken: { type: String },
      isConnected: { type: Boolean, default: false },
      userId: { type: String },       // HubSpot portal/hub ID
      email: { type: String },
      timezone: { type: String },
      apiBaseUrl: { type: String, default: "https://api.hubapi.com" },
      tokenExpiresAt: { type: Date }, // HubSpot tokens expire in 30 min
    },

    pipedrive: {
      accessToken: { type: String },
      refreshToken: { type: String },
      isConnected: { type: Boolean, default: false },
      userId: { type: String },
      email: { type: String },
      companyDomain: { type: String }, // e.g. "mycompany.pipedrive.com"
      apiBaseUrl: { type: String }, // e.g. "https://mycompany.pipedrive.com"
      tokenExpiresAt: { type: Date },
    },

    password: {
      type: String,
      required: function () {
        // ✅ Only require password if the user is completing signup, not being added by admin
        return this.isVerified && (!this.provider || this.provider === "local");
      },
    },

    linkedin: {
      type: String,
      // default: "Dummy Firstname",
    },
    instagram: {
      type: String,
      // default: "Dummy Firstname",
    },
    telegram: {
      type: String,
      // default: "Dummy Firstname",
    },
    twitter: {
      type: String,
      // default: "Dummy Firstname",
    },
    facebook: {
      type: String,
      // default: "Dummy Firstname",
    },
    designation: {
      type: String,
      // default: "Dummy Firstname",
    },

    profileImageURL: {
      type: String,
    },

    // Company branding logo (companyAdmin only). Shown top-left for the admin and their agents.
    companyLogoURL: {
      type: String,
      default: "",
    },

    referralCode: {
      type: String,
      unique: true,
      sparse: true,
    },

    referredBy: {
      /////user id of user who referred this user
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
    },

    myReferrals: {
      type: [
        new mongoose.Schema(
          {
            _id: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
            firstname: { type: String, default: "" },
            lastname: { type: String, default: "" },
            email: { type: String, default: "" },
            phonenumbers: [
              {
                countryCode: { type: String, default: "" },
                number: { type: String, default: "" },
                _id: false,
              },
            ],
            signupDate: { type: Date, default: null },
          },
          { _id: false }
        ), // avoid auto subdoc _id (we keep the _id field for referred user)
      ],
      default: [],
    },

    // Cache for referral credits before they're applied to Stripe
    cache_credits: {
      type: Number,
      default: 0,
    },

    // Contact Statuses for this user/company
    // Company-defined agent statuses (companyAdmin doc only). Unset = default Break + Lunch.
    agentStatuses: {
      type: [
        {
          _id: false,
          key: { type: String, required: true, trim: true },
          label: { type: String, required: true, trim: true },
          color: { type: String, required: true, trim: true },
        },
      ],
      default: undefined,
    },

    contactStatuses: {
      type: [
        {
          _id: false,
          value: {
            type: String,
            required: true,
            trim: true,
          },
          label: {
            type: String,
            required: true,
            trim: true,
          },
        },
      ],
      default: [
        { value: "interested", label: "Interested" },
        { value: "notInterested", label: "Not Interested" },
        { value: "called", label: "Called" },
        { value: "notValid", label: "Not Valid" },
        { value: "contacted", label: "Contacted" },
        { value: "win", label: "Win" },
        { value: "lost", label: "Lost" },
        { value: "noAnswer", label: "No Answer" },
      ],
    },

    // Lead Statuses for this user/company
    leadStatuses: {
      type: [
        {
          _id: false,
          value: {
            type: String,
            required: true,
            trim: true,
          },
          label: {
            type: String,
            required: true,
            trim: true,
          },
          group: {
            type: Number,
            required: true,
          },
          isDefault: {
            type: Boolean,
            default: false,
          },
        },
      ],
      default: [
        { value: "interested", label: "Interested", group: 1, isDefault: true },
        { value: "followup", label: "Follow Up", group: 2, isDefault: true },
        { value: "win", label: "Win", group: 3, isDefault: true },
        { value: "lost", label: "Lost", group: 3, isDefault: false },
        { value: "callBack", label: "Call Back", group: 4, isDefault: false },
        { value: "noAnswer", label: "No Answer", group: 4, isDefault: false },
        {
          value: "callSuccess",
          label: "Call Success",
          group: 5,
          isDefault: true,
        },
      ],
    },

    // ─── Stripe & Subscription ───────────────────────────────────────────
    stripeCustomerId: { type: String, default: null },

    // Trial configuration
    trialDurationDays: { type: Number, default: 7 }, // admin-overrideable per user
    trialStartedAt: { type: Date, default: null },
    trialEndsAt: { type: Date, default: null },

    resetPasswordToken: { type: String },
    resetPasswordExpires: { type: Date },
  },
  { timestamps: true }
);

userSchema.post("save", async function (doc, next) {
  try {
    if (doc.role === "companyAdmin") {

      const existingFaq = await FAQ.findOne({ createdBy: doc._id });

      if (!existingFaq) {

        const faqs = defaultFaqs.map((faq) => ({
          question: faq.question,
          answer: faq.answer,
          createdBy: doc._id,
        }));

        await FAQ.insertMany(faqs);

        console.log("Default FAQs created for:", doc._id);
      }

    }

    next();
  } catch (error) {
    console.error("Default FAQ creation error:", error);
    next(error);
  }
});

userSchema.pre("save", function (next) {
  const user = this;
  // 🛑 Assign serial number if not already set
  // if (!user.serialNumber) {
  //   user.serialNumber = await this.constructor.getNextSerialNumber();
  // }
  if (!user.isModified("password")) return next();

  const salt = randomBytes(16).toString();
  const hashPassword = createHmac("sha256", salt)
    .update(user.password)
    .digest("hex");

  this.salt = salt;
  this.password = hashPassword;
  next();
});

userSchema.static(
  "matchPasswordAndGenerateToken",
  async function ({ email, phonenumber, countryCode, password }) {
    if (!password || (!email && !phonenumber)) {
      throw new Error("Email or phone number and password are required");
    }

    const query = email
      ? { email }
      : // : { phonenumbers: { $in: [phonenumber] } }; // assuming you store phone numbers as array
      { phonenumbers: { $elemMatch: { countryCode, number: phonenumber } } };

    const user = await this.findOne(query);
    if (!user) throw new Error("User not found");

    const hash = createHmac("sha256", user.salt).update(password).digest("hex");
    if (hash !== user.password) throw new Error("Password not matched");

    return createTokenforUser(user);
  }
);

// 🚨 Prevent duplicate phone numbers globally
userSchema.index(
  { "phonenumbers.countryCode": 1, "phonenumbers.number": 1 },
  { unique: true, sparse: true }
);

userSchema.index({ nextActivationEmailAt: 1 }, { sparse: true });

const User = model("User", userSchema);
module.exports = User;
