const path = require("path");
const { PutObjectCommand, DeleteObjectCommand } = require("@aws-sdk/client-s3");
const s3 = require("./s3");

const WABA_BUCKET = process.env.AWS_BUCKET_NAME_WABA || process.env.AWS_BUCKET_NAME;

const MEDIA_FOLDER_MAP = {
  image: "images",
  video: "videos",
  audio: "audio",
  document: "documents",
  sticker: "stickers"
};

const Template_MEDIA_FOLDER_MAP = {
  image: "image",
  video: "video",
  document: "document",
};

//image | video | document
// format === "IMAGE" || format === "VIDEO" || format === "DOCUMENT"

async function uploadWhatsAppMediaToS3({
  userId,
  messageType,
  buffer,
  mimeType,
  originalName = "file"
}) {
  // const { AWS_BUCKET_NAME_WABA } = getConfig()
  const ext = mimeType.split("/")[1] || "bin";
  const folder = MEDIA_FOLDER_MAP[messageType] || "others";

  const key = `users/${userId}/whatsapp/chats/${folder}/${path.basename(originalName)}_${Date.now()}.${ext}`;

  await s3.send(
    new PutObjectCommand({
      // Bucket: WABA_BUCKET,
      Bucket: WABA_BUCKET,
      Key: key,
      Body: buffer,
      ContentType: mimeType
    })
  );

  return `https://${WABA_BUCKET}.s3.${process.env.AWS_REGION}.amazonaws.com/${key}`;
  // return `https://${WABA_BUCKET}.s3.${process.env.AWS_REGION}.amazonaws.com/${key}`;
}

async function uploadWhatsAppMediaTemplateToS3({
  userId,
  messageType,
  buffer,
  mimeType,
  originalName = "file"
}) {
  // const { AWS_BUCKET_NAME_WABA } = getConfig()
  const ext = mimeType.split("/")[1] || "bin";
  const folder = Template_MEDIA_FOLDER_MAP[messageType] || "others";
  const key = `users/${userId}/whatsapp/template/${folder}/${originalName}_${Date.now()}.${ext}`;

  await s3.send(
    new PutObjectCommand({
      // Bucket: WABA_BUCKET,
      Bucket: WABA_BUCKET,
      Key: key,
      Body: buffer,
      ContentType: mimeType
    })
  );

  // return `https://${WABA_BUCKET}.s3.${process.env.AWS_REGION}.amazonaws.com/${key}`;
  return `https://${WABA_BUCKET}.s3.${process.env.AWS_REGION}.amazonaws.com/${key}`;
}

async function uploadWhatsAppMediaProfileToS3({
  userId,
  buffer,
  mimeType,
  originalName = "profile"
}) {
  // const { AWS_BUCKET_NAME_WABA } = getConfig()
  const ext = mimeType.split("/")[1] || "bin";

  const key = `users/${userId}/whatsapp/profile/${originalName}_${Date.now()}.${ext}`;

  await s3.send(
    new PutObjectCommand({
      // Bucket: WABA_BUCKET,
      Bucket: WABA_BUCKET,
      Key: key,
      Body: buffer,
      ContentType: mimeType
    })
  );

  // return `https://${WABA_BUCKET}.s3.${process.env.AWS_REGION}.amazonaws.com/${key}`;
  return `https://${WABA_BUCKET}.s3.${process.env.AWS_REGION}.amazonaws.com/${key}`;
}


async function deleteWhatsAppMediaFromS3(url) {
  try {
    // Extract S3 key from URL: https://bucket.s3.region.amazonaws.com/key
    const urlObj = new URL(url);
    const key = urlObj.pathname.replace(/^\//, "");
    if (!key) return;
    const { DeleteObjectCommand } = require("@aws-sdk/client-s3");
    await s3.send(new DeleteObjectCommand({ Bucket: WABA_BUCKET, Key: key }));
  } catch {
    // Best-effort — don't throw
  }
}

module.exports = { uploadWhatsAppMediaToS3, uploadWhatsAppMediaTemplateToS3, uploadWhatsAppMediaProfileToS3, deleteWhatsAppMediaFromS3 };
