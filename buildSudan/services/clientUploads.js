import { randomUUID } from "node:crypto";
import { CopyObjectCommand, DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { createPresignedPost } from "@aws-sdk/s3-presigned-post";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

export const MAX_CLIENT_ATTACHMENT_BYTES = 2 * 1024 * 1024;
export const CLIENT_UPLOAD_EXPIRY_SECONDS = 300;
const allowedTypes = new Set(["image/jpeg", "image/png", "image/webp", "application/pdf"]);

const s3 = new S3Client({
  region: process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || "us-east-1",
});
export const clientUploadDeps = {
  send: (command) => s3.send(command),
  sign: (command) => getSignedUrl(s3, command, { expiresIn: CLIENT_UPLOAD_EXPIRY_SECONDS }),
};

const attachmentNames = new Set([
  "identityDocument",
  "propertySearchCertificate",
  "accessAuthorization",
]);
const uuidPattern = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";

function getBucket() {
  const bucket = process.env.BUILDSUDAN_UPLOAD_BUCKET;
  if (!bucket) {
    throw new Error("BUILDSUDAN_UPLOAD_BUCKET is required for client uploads");
  }
  return bucket;
}

function invalidAttachment(message) {
  const error = new Error(message);
  error.status = 400;
  return error;
}

export function validClientAttachment(contentType, size) {
  return typeof contentType === "string" &&
    allowedTypes.has(contentType) &&
    Number.isSafeInteger(size) &&
    size > 0 &&
    size <= MAX_CLIENT_ATTACHMENT_BYTES;
}

export async function createClientAttachmentUpload(userId, contentType, size) {
  const bucket = getBucket();
  const key = `buildsudan/staging/${String(userId)}/${randomUUID()}`;
  const upload = await createPresignedPost(s3, {
    Bucket: bucket,
    Key: key,
    Expires: CLIENT_UPLOAD_EXPIRY_SECONDS,
    Fields: {
      "Content-Type": contentType,
      "Content-Disposition": "attachment",
      "x-amz-server-side-encryption": "AES256",
    },
    Conditions: [["content-length-range", size, size]],
  });
  return { key, upload, expiresIn: CLIENT_UPLOAD_EXPIRY_SECONDS };
}

export function isAttachmentName(name) {
  return attachmentNames.has(name);
}

export async function deletePromotedAttachments(keys) {
  if (!keys.length) return;
  const bucket = getBucket();
  const results = await Promise.allSettled(keys.map((key) =>
    clientUploadDeps.send(new DeleteObjectCommand({ Bucket: bucket, Key: key })),
  ));
  if (results.some((result) => result.status === "rejected")) {
    throw new Error("Could not clean up promoted BuildSudan attachments");
  }
}

export async function promoteClientAttachments(userId, attachments) {
  if (!attachments || typeof attachments !== "object" || Array.isArray(attachments)) {
    throw invalidAttachment("A valid attachment list is required");
  }
  const entries = Object.entries(attachments);
  const ownerId = String(userId);
  const stagingPattern = new RegExp(`^buildsudan/staging/${ownerId}/${uuidPattern}$`);
  const seenKeys = new Set();
  const bucket = getBucket();
  const validated = [];

  for (const [name, attachment] of entries) {
    if (!isAttachmentName(name) || !attachment || typeof attachment !== "object" ||
        typeof attachment.fileName !== "string" || !attachment.fileName.trim() ||
        attachment.fileName.length > 255 || !validClientAttachment(attachment.contentType, attachment.size) ||
        typeof attachment.stagedKey !== "string" || !stagingPattern.test(attachment.stagedKey) ||
        seenKeys.has(attachment.stagedKey)) {
      throw invalidAttachment("Invalid client attachment");
    }
    seenKeys.add(attachment.stagedKey);
    let head;
    try {
      head = await clientUploadDeps.send(new HeadObjectCommand({ Bucket: bucket, Key: attachment.stagedKey }));
    } catch (error) {
      if (error.$metadata?.httpStatusCode === 404 || error.name === "NotFound") {
        throw invalidAttachment("Uploaded attachment was not found");
      }
      throw error;
    }
    if (head.ContentLength !== attachment.size || head.ContentType !== attachment.contentType ||
        head.ServerSideEncryption !== "AES256" || !head.ETag) {
      throw invalidAttachment("Uploaded attachment does not match its metadata");
    }
    validated.push({ name, attachment, etag: head.ETag });
  }

  const promotedKeys = [];
  const result = {};
  try {
    for (const { name, attachment, etag } of validated) {
      const key = `buildsudan/documents/${ownerId}/${randomUUID()}`;
      const source = `${encodeURIComponent(bucket)}/${attachment.stagedKey.split("/").map(encodeURIComponent).join("/")}`;
      await clientUploadDeps.send(new CopyObjectCommand({
        Bucket: bucket,
        Key: key,
        CopySource: source,
        CopySourceIfMatch: etag,
        MetadataDirective: "REPLACE",
        ContentType: attachment.contentType,
        ContentDisposition: "attachment",
        ServerSideEncryption: "AES256",
      }));
      promotedKeys.push(key);
      result[name] = {
        fileName: attachment.fileName.trim(),
        contentType: attachment.contentType,
        storageKey: key,
      };
    }
    return { attachments: result, promotedKeys };
  } catch (error) {
    try {
      await deletePromotedAttachments(promotedKeys);
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Failed to promote and clean up BuildSudan attachments");
    }
    throw error;
  }
}

export async function signClientAttachment(storageKey, ownerId) {
  const owner = String(ownerId);
  const pattern = new RegExp(`^buildsudan/documents/${owner}/${uuidPattern}$`);
  if (typeof storageKey !== "string" || !pattern.test(storageKey)) {
    throw new Error("Invalid stored BuildSudan attachment key");
  }
  return clientUploadDeps.sign(new GetObjectCommand({
    Bucket: getBucket(),
    Key: storageKey,
    ResponseContentDisposition: "attachment",
  }));
}
