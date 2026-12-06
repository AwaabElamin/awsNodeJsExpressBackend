const crypto = require("crypto");
const path = require("path");
const {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} = require("@aws-sdk/client-s3");
const { getSignedUrl } = require("@aws-sdk/s3-request-presigner");
const { createPresignedPost } = require("@aws-sdk/s3-presigned-post");

// Property Management files live in the private AutoHub bucket under their own prefix.
const KEY_PREFIX = "property-management/";
const SIGNED_URL_TTL_SECONDS = 3600;
const UPLOAD_URL_TTL_SECONDS = 300;

const extensionByType = new Map([
  ["image/jpeg", "jpg"],
  ["image/png", "png"],
  ["image/webp", "webp"],
  ["application/pdf", "pdf"],
  ["application/msword", "doc"],
  ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "docx"],
]);
const uploadRules = {
  properties: {
    maxBytes: 5 * 1024 * 1024,
    types: ["image/jpeg", "image/png", "image/webp"],
  },
  contracts: {
    maxBytes: 10 * 1024 * 1024,
    types: [
      "application/pdf",
      "image/jpeg",
      "image/png",
      "image/webp",
      "application/msword",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ],
  },
  payments: {
    maxBytes: 5 * 1024 * 1024,
    types: ["application/pdf", "image/jpeg", "image/png", "image/webp"],
  },
  vouchers: {
    maxBytes: 5 * 1024 * 1024,
    types: ["application/pdf", "image/jpeg", "image/png", "image/webp"],
  },
};

const s3 = new S3Client({
  region: process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || "us-east-1",
});

// Indirection so tests can stub S3 without network access.
const deps = {
  send: (command) => s3.send(command),
  sign: (command) => getSignedUrl(s3, command, { expiresIn: SIGNED_URL_TTL_SECONDS }),
  signUpload: (params) => createPresignedPost(s3, params),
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

const isStoredKeyForFolder = (value, folder) =>
  isStoredKey(value) && value.startsWith(`${KEY_PREFIX}${folder}/`);

const isHttpUrl = (value) => typeof value === "string" && /^https?:\/\//i.test(value);

// Direct-upload keys embed the uploader so a submitted key can be bound back
// to the account that was granted the upload: {prefix}{folder}/{userId}/{uuid}.{ext}
const UPLOADER_SEGMENT_SOURCE = "[A-Za-z0-9_-]{1,64}";
const UPLOADER_SEGMENT = new RegExp(`^${UPLOADER_SEGMENT_SOURCE}$`);
const UUID_V4 = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";

const httpError = (status, message) => Object.assign(new Error(message), { status });

const uploaderSegment = (userId) => {
  const segment = String(userId ?? "");
  if (!UPLOADER_SEGMENT.test(segment)) throw httpError(401, "A valid uploader identity is required");
  return segment;
};

const extensionsFor = (rule) => [...new Set(rule.types.map((type) => extensionByType.get(type)))];

const directKeyPattern = (folder) => {
  const rule = uploadRules[folder];
  if (!rule) return null;
  return new RegExp(
    `^${KEY_PREFIX}${folder}/${UPLOADER_SEGMENT_SOURCE}/${UUID_V4}\\.(${extensionsFor(rule).join("|")})$`,
  );
};

const isDirectKey = (value, folder) => {
  const pattern = directKeyPattern(folder);
  return Boolean(pattern) && typeof value === "string" && pattern.test(value);
};

// Accepts a direct-upload key only when it was issued to `userId` for `folder`
// and the object actually exists in S3 with the constraints the presigned POST
// enforced (type, size, encryption).
async function verifyDirectKey(folder, key, userId) {
  const rule = uploadRules[folder];
  if (!rule) throw new Error("Unsupported upload purpose");
  const uploader = uploaderSegment(userId);
  if (!isDirectKey(key, folder)) throw httpError(400, "Invalid upload key");
  if (!key.startsWith(`${KEY_PREFIX}${folder}/${uploader}/`)) {
    throw httpError(403, "Uploaded file was not issued to this account");
  }

  let head;
  try {
    head = await deps.send(new HeadObjectCommand({ Bucket: getBucket(), Key: key }));
  } catch (error) {
    // Without s3:ListBucket, S3 answers a HEAD on a missing key with 403
    // rather than 404; both mean the key cannot be used.
    const status = error?.$metadata?.httpStatusCode;
    const unusable = status === 404 || status === 403 ||
      ["NotFound", "NoSuchKey", "Forbidden"].includes(error?.name);
    if (unusable) throw httpError(400, "Uploaded file was not found");
    throw error;
  }

  const contentType = String(head?.ContentType || "").toLowerCase();
  const extension = key.slice(key.lastIndexOf(".") + 1);
  const size = head?.ContentLength;
  if (
    !rule.types.includes(contentType) ||
    extensionByType.get(contentType) !== extension ||
    !Number.isSafeInteger(size) || size < 1 || size > rule.maxBytes ||
    head?.ServerSideEncryption !== "AES256"
  ) {
    throw httpError(400, "Uploaded file does not match the upload policy");
  }
  return key;
}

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

// Creates a short-lived, size- and content-type-constrained form POST. The
// bucket remains private; callers only receive a temporary upload capability
// for a key bound to their own account.
async function createUploadPost(folder, { contentType, size }, userId) {
  const rule = uploadRules[folder];
  if (!rule) throw new Error("Unsupported upload purpose");
  const uploader = uploaderSegment(userId);
  const normalizedType = String(contentType || "").toLowerCase();
  if (!rule.types.includes(normalizedType)) {
    throw new Error(`Unsupported ${folder} file type`);
  }
  const byteSize = Number(size);
  if (!Number.isSafeInteger(byteSize) || byteSize < 1 || byteSize > rule.maxBytes) {
    throw new Error(`File size must be between 1 byte and ${rule.maxBytes} bytes`);
  }

  const extension = extensionByType.get(normalizedType);
  const key = `${KEY_PREFIX}${folder}/${uploader}/${crypto.randomUUID()}.${extension}`;
  const post = await deps.signUpload({
    Bucket: getBucket(),
    Key: key,
    Expires: UPLOAD_URL_TTL_SECONDS,
    Fields: {
      "Content-Type": normalizedType,
      "x-amz-server-side-encryption": "AES256",
    },
    Conditions: [
      ["content-length-range", 1, rule.maxBytes],
      ["eq", "$Content-Type", normalizedType],
      ["eq", "$x-amz-server-side-encryption", "AES256"],
    ],
  });
  return { ...post, key };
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
  UPLOAD_URL_TTL_SECONDS,
  deps,
  isDirectKey,
  isHttpUrl,
  isStoredKey,
  isStoredKeyForFolder,
  createUploadPost,
  resolveFileUrl,
  storeFile,
  verifyDirectKey,
};
