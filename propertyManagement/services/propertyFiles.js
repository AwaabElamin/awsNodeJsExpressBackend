const crypto = require("crypto");
const path = require("path");
const { GetObjectCommand, PutObjectCommand, S3Client } = require("@aws-sdk/client-s3");
const { getSignedUrl } = require("@aws-sdk/s3-request-presigner");

// Property Management files live in the private AutoHub bucket under their own prefix.
const KEY_PREFIX = "property-management/";
const SIGNED_URL_TTL_SECONDS = 3600;

const extensionByType = new Map([
  ["image/jpeg", "jpg"],
  ["image/png", "png"],
  ["image/webp", "webp"],
  ["application/pdf", "pdf"],
  ["application/msword", "doc"],
  ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "docx"],
]);

const s3 = new S3Client({
  region: process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || "us-east-1",
});

// Indirection so tests can stub S3 without network access.
const deps = {
  send: (command) => s3.send(command),
  sign: (command) => getSignedUrl(s3, command, { expiresIn: SIGNED_URL_TTL_SECONDS }),
};

function getBucket() {
  const bucket = process.env.PROPERTY_S3_BUCKET || process.env.AUTOHUB_S3_BUCKET;
  if (!bucket) {
    throw new Error("PROPERTY_S3_BUCKET or AUTOHUB_S3_BUCKET is required for property file uploads.");
  }
  return bucket;
}

const isStoredKey = (value) =>
  typeof value === "string" &&
  value.startsWith(KEY_PREFIX) &&
  value.length > KEY_PREFIX.length &&
  !value.includes("..");

const isHttpUrl = (value) => typeof value === "string" && /^https?:\/\//i.test(value);

function extensionFor(file) {
  const byType = extensionByType.get(String(file.mimetype || "").toLowerCase());
  if (byType) return byType;
  const fromName = path.extname(file.originalname || "").replace(".", "").toLowerCase();
  return /^[a-z0-9]{1,8}$/.test(fromName) ? fromName : "bin";
}

// Uploads a multer memory-storage file and returns the stored S3 key.
async function storeFile(folder, file) {
  if (!file || !Buffer.isBuffer(file.buffer) || file.buffer.length === 0) {
    throw new Error("Uploaded file is empty");
  }
  if (!/^[a-z-]+$/.test(folder)) throw new Error("Invalid upload folder");
  const key = `${KEY_PREFIX}${folder}/${crypto.randomUUID()}.${extensionFor(file)}`;
  await deps.send(
    new PutObjectCommand({
      Bucket: getBucket(),
      Key: key,
      Body: file.buffer,
      ContentType: file.mimetype || "application/octet-stream",
      ServerSideEncryption: "AES256",
    }),
  );
  return key;
}

// Turns a stored value into something a browser can load. Legacy "/uploads/..."
// paths pointed at ephemeral disk and are gone, so they resolve to "".
async function resolveFileUrl(value) {
  if (isHttpUrl(value)) return value;
  if (!isStoredKey(value)) return "";
  return deps.sign(new GetObjectCommand({ Bucket: getBucket(), Key: value }));
}

module.exports = {
  KEY_PREFIX,
  SIGNED_URL_TTL_SECONDS,
  deps,
  isHttpUrl,
  isStoredKey,
  resolveFileUrl,
  storeFile,
};
