/**
 * WhatsApp Flows End-to-End Encryption
 * Used for dynamic flows with a data exchange endpoint.
 *
 * Protocol:
 *  1. Meta sends: { encrypted_flow_data, encrypted_aes_key, initial_vector }
 *  2. Decrypt AES key with RSA private key (OAEP/SHA-256)
 *  3. Decrypt payload with AES-128-GCM using decrypted key + IV
 *     - auth tag is last 16 bytes of encrypted_flow_data
 *  4. Process request, build response JSON
 *  5. Encrypt response with AES-128-GCM, flipping the IV (each byte ^ 0xFF)
 *  6. Return { encrypted_response: base64 }
 */

const crypto = require("crypto");

/**
 * Decrypt an incoming encrypted Flow request from Meta.
 * @param {Object} body - { encrypted_flow_data, encrypted_aes_key, initial_vector }
 * @param {string} privatePem - RSA private key PEM string
 * @returns {{ decryptedBody: Object, aesKey: Buffer, iv: Buffer }}
 */
function decryptFlowRequest(body, privatePem) {
  const { encrypted_flow_data, encrypted_aes_key, initial_vector } = body;

  if (!encrypted_flow_data || !encrypted_aes_key || !initial_vector) {
    throw new Error("Missing encrypted_flow_data, encrypted_aes_key, or initial_vector");
  }

  // 1. Decrypt AES-128 key using RSA-OAEP SHA-256
  const aesKey = crypto.privateDecrypt(
    {
      key: privatePem,
      padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: "sha256",
    },
    Buffer.from(encrypted_aes_key, "base64")
  );

  // 2. Decrypt payload using AES-128-GCM
  const iv = Buffer.from(initial_vector, "base64");
  const encryptedData = Buffer.from(encrypted_flow_data, "base64");

  const TAG_LENGTH = 16;
  const encryptedBody = encryptedData.slice(0, -TAG_LENGTH);
  const authTag       = encryptedData.slice(-TAG_LENGTH);

  const decipher = crypto.createDecipheriv("aes-128-gcm", aesKey, iv);
  decipher.setAuthTag(authTag);

  const decrypted = Buffer.concat([decipher.update(encryptedBody), decipher.final()]);

  return {
    decryptedBody: JSON.parse(decrypted.toString("utf8")),
    aesKey,
    iv,
  };
}

/**
 * Encrypt a response to send back to Meta.
 * IMPORTANT: The IV for the response must have every byte flipped (^ 0xFF).
 * @param {Object} responseBody - plain JSON to encrypt
 * @param {Buffer} aesKey - 16-byte AES key from the request
 * @param {Buffer} iv - original IV from the request (will be flipped internally)
 * @returns {string} base64-encoded encrypted response
 */
function encryptFlowResponse(responseBody, aesKey, iv) {
  // Flip every byte of the IV
  const flippedIV = Buffer.from(iv.map((b) => b ^ 0xff));

  const cipher = crypto.createCipheriv("aes-128-gcm", aesKey, flippedIV);
  const encrypted = Buffer.concat([
    cipher.update(JSON.stringify(responseBody), "utf8"),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();

  // Append the 16-byte GCM auth tag to the ciphertext
  return Buffer.concat([encrypted, authTag]).toString("base64");
}

/**
 * Generate an RSA 2048-bit key pair for Flow encryption.
 * Call this once to generate keys; upload the public key to Meta.
 * Store the private key as the WABA_FLOW_PRIVATE_KEY env variable.
 * @returns {{ publicKey: string, privateKey: string }}
 */
function generateRsaKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding:  { type: "spki",  format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  return { publicKey, privateKey };
}

/**
 * Get the private key PEM from env (with newline replacement for Lambda).
 * Lambda env vars strip newlines — store as literal \n and we restore them.
 */
function getPrivateKeyPem() {
  const raw = process.env.WABA_FLOW_PRIVATE_KEY || "";
  if (!raw) return null;
  // Lambda stores newlines as literal \n
  return raw.replace(/\\n/g, "\n");
}

module.exports = { decryptFlowRequest, encryptFlowResponse, generateRsaKeyPair, getPrivateKeyPem };
