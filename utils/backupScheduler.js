/**
 * Automated database backup — uploads a ZIP to S3 every 2 hours.
 * Backups are stored under:   s3://{BUCKET}/backups/voycell-backup-{timestamp}.zip
 * Backups older than 7 days are deleted automatically after each run.
 */

const archiver    = require("archiver");
const { PassThrough, Readable } = require("stream");
const mongoose    = require("mongoose");
const {
  PutObjectCommand,
  ListObjectsV2Command,
  DeleteObjectCommand,
  GetObjectCommand,
} = require("@aws-sdk/client-s3");
const { getSignedUrl } = require("@aws-sdk/s3-request-presigner");
const { EJSON }  = require("bson");

// Reuse the existing S3 client — same credentials that work for WhatsApp media
const s3 = require("./s3");

const BUCKET            = process.env.AWS_BUCKET_NAME;
const BACKUP_PREFIX     = "backups/";
const RETENTION_DAYS    = 7;
const EXCLUDE_COLLECTIONS = ["apilogs", "useractivitys", "usersessions"];

// ── Core: build ZIP in memory + upload ────────────────────────────────────────
const runBackup = async () => {
  if (!BUCKET) {
    console.warn("[Backup] AWS_BUCKET_NAME not set — skipping.");
    return { success: false, message: "AWS_BUCKET_NAME not configured" };
  }

  // Reuse existing connection — override socketTimeoutMS per-cursor via maxTimeMS(0)
  const db = mongoose.connection.db;

  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const key       = `${BACKUP_PREFIX}voycell-backup-${timestamp}.zip`;

  console.log(`[Backup] Starting backup → s3://${BUCKET}/${key}`);

  const passthrough = new PassThrough();

  // level 1 = fastest compression, ~5x less CPU than level 6
  const archive = archiver("zip", { zlib: { level: 1 } });
  archive.on("error", (err) => {
    console.error("[Backup] Archiver error:", err.message);
    passthrough.destroy(err);
  });
  archive.pipe(passthrough);

  console.log("[Backup] Listing collections...");
  const infos = await db.listCollections().toArray();
  const names = infos
    .map((c) => c.name)
    .filter((n) => !EXCLUDE_COLLECTIONS.includes(n.toLowerCase()));
  console.log(`[Backup] ${names.length} collections to back up: ${names.join(", ")}`);

  const dateStr = new Date().toISOString().slice(0, 10);

  // S3 upload must start BEFORE the loop — passthrough needs a consumer or archiver
  // blocks waiting to write, jsonStream never ends, loop hangs until 300s timeout.
  console.log("[Backup] Starting S3 upload stream...");
  const uploadPromise = s3.send(new PutObjectCommand({
    Bucket:      BUCKET,
    Key:         key,
    Body:        passthrough,
    ContentType: "application/zip",
    Metadata:    { "backup-date": dateStr, "collections": String(names.length) },
  }));
  uploadPromise.catch((err) => console.error("[Backup] S3 upload error:", err.message));

  // Stream each collection as a JSON array — one doc at a time, no full-collection RAM buffer
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    console.log(`[Backup] [${i + 1}/${names.length}] Streaming collection: ${name}`);
    const t0 = Date.now();
    const jsonStream = collectionToJSONStream(db, name);
    archive.append(jsonStream, { name: `${name}.json` });
    await new Promise((resolve, reject) => {
      jsonStream.on("end", resolve);
      jsonStream.on("error", (err) => {
        console.error(`[Backup] Stream error on ${name}:`, err.message);
        reject(err);
      });
    });
    console.log(`[Backup] [${i + 1}/${names.length}] Done ${name} (${Date.now() - t0}ms)`);
  }

  console.log("[Backup] Appending restore script and README...");
  archive.append(generateRestoreScript(names), { name: "restore.sh" });
  archive.append(generateReadme(names, dateStr),  { name: "README.txt" });

  console.log("[Backup] Finalizing archive...");
  await archive.finalize();
  console.log("[Backup] Archive finalized, waiting for S3 upload to complete...");
  await uploadPromise;

  console.log(`[Backup] ✅ Uploaded → ${key}`);

  await cleanOldBackups();

  return { success: true, key, collections: names.length };
};

// ── Cleanup: delete backups older than retention window ───────────────────────
const cleanOldBackups = async () => {
  if (!BUCKET) return;
  const cutoff = Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000;

  const list = await s3.send(new ListObjectsV2Command({
    Bucket: BUCKET,
    Prefix: BACKUP_PREFIX,
  }));

  const toDelete = (list.Contents || []).filter(
    (obj) => obj.LastModified && new Date(obj.LastModified).getTime() < cutoff
  );

  for (const obj of toDelete) {
    await s3.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: obj.Key }));
    console.log(`[Backup] Deleted old backup: ${obj.Key}`);
  }
};

// ── List backups with pre-signed download URLs (1h expiry) ───────────────────
const listBackups = async () => {
  if (!BUCKET) return [];
  const list = await s3.send(new ListObjectsV2Command({
    Bucket: BUCKET,
    Prefix: BACKUP_PREFIX,
  }));

  const items = (list.Contents || [])
    .filter((obj) => obj.Key !== BACKUP_PREFIX) // exclude folder placeholder
    .sort((a, b) => new Date(b.LastModified) - new Date(a.LastModified));

  return Promise.all(items.map(async (obj) => {
    const url = await getSignedUrl(
      s3,
      new GetObjectCommand({ Bucket: BUCKET, Key: obj.Key }),
      { expiresIn: 3600 }
    );
    return {
      key:          obj.Key,
      filename:     obj.Key.replace(BACKUP_PREFIX, ""),
      sizeBytes:    obj.Size,
      lastModified: obj.LastModified,
      downloadUrl:  url,
    };
  }));
};

// Scheduling is handled externally by cron-job.org calling POST /cron/backup every 2 hours.
// No in-process scheduler — Lambda is ephemeral and node-cron doesn't work reliably on it.

// Streams a collection as a JSON array one doc at a time — keeps RAM near zero
function collectionToJSONStream(db, collectionName) {
  async function* gen() {
    yield "[";
    let first = true;
    const cursor = db.collection(collectionName).find({}).batchSize(1000);
    for await (const doc of cursor) {
      if (!first) yield ",";
      yield EJSON.stringify(doc, { relaxed: false });
      first = false;
    }
    yield "]";
  }
  return Readable.from(gen());
}

function generateRestoreScript(names) {
  return [
    "#!/bin/bash",
    "# VOYCELL Database Restore Script",
    "# Usage: bash restore.sh <mongodb_connection_string> <database_name>",
    "# Example: bash restore.sh \"mongodb+srv://user:pass@cluster.mongodb.net\" voycell",
    "",
    'MONGO_URI="${1}"',
    'DB_NAME="${2:-voycell}"',
    "",
    'if [ -z "$MONGO_URI" ]; then',
    '  echo "Error: provide a MongoDB connection string as the first argument."',
    "  exit 1",
    "fi",
    "",
    'SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"',
    'echo "Restoring into database: $DB_NAME"',
    "",
    ...names.flatMap((name) => [
      `echo "Importing ${name}..."`,
      `mongoimport --uri "$MONGO_URI" --db "$DB_NAME" --collection "${name}" --file "$SCRIPT_DIR/${name}.json" --jsonArray --drop`,
    ]),
    "",
    'echo "Restore complete."',
  ].join("\n");
}

function generateReadme(names, dateStr) {
  return [
    "VOYCELL Automated Database Backup",
    `Date: ${dateStr}`,
    `Collections backed up: ${names.length}`,
    "",
    ...names.map((n) => `  ${n}.json`),
    "",
    "Restore: mongoimport --uri <connection_string> --db voycell --collection <name> --file <name>.json --jsonArray --drop",
  ].join("\n");
}

module.exports = { runBackup, listBackups };
