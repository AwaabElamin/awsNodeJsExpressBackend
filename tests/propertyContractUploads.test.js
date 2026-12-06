const assert = require("node:assert/strict");
const { test } = require("node:test");
const express = require("express");
const mongoose = require("mongoose");

const identity = { userId: "owner-1", role: "owner" };
const tenant = {
  _id: "tenant-1",
  property_id: "property-1",
  name: "Tenant",
  save: async () => tenant,
};
const contractRows = [];
let propertyOwnerId = "owner-1";

// Direct-upload keys are bound to the uploader: {folder}/{userId}/{uuid}.{ext}
const directKey = (folder, user, ext, uuid = "0f7d5c9e-6f2b-4a7e-9c1d-2b3a4c5d6e7f") =>
  `property-management/${folder}/${user}/${uuid}.${ext}`;
const headFor = (key) => ({
  ContentType: key.endsWith(".pdf") ? "application/pdf" : "image/png",
  ContentLength: 2048,
  ServerSideEncryption: "AES256",
});

function mockModule(name, exports) {
  const filename = require.resolve(name);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
}

mockModule("../propertyManagement/middleware/auth", (req, res, next) => {
  req.userData = { ...identity };
  next();
});
mockModule("../propertyManagement/models/Contract", {
  create: async (docs) => {
    const rows = docs.map((doc, index) => ({ _id: `contract-${index + 1}`, ...doc }));
    contractRows.push(...rows);
    return rows;
  },
  findById: () => ({
    session: async () => ({ _id: "contract-1", property_id: "property-1", tenant_id: "tenant-1" }),
  }),
  findByIdAndUpdate: async (id, update) => {
    contractRows[0] = { ...contractRows[0], ...update.$set };
    return contractRows[0];
  },
});
mockModule("../propertyManagement/models/Tenant", {
  findById: () => ({ session: async () => tenant }),
});
mockModule("../propertyManagement/models/Property", {
  findById: () => ({
    session: async () => ({ _id: "property-1", owner_id: propertyOwnerId, ownerships: [] }),
  }),
  findByIdAndUpdate: () => ({ session: async () => null }),
});

const contractsRouter = require("../propertyManagement/routes/contracts");

async function serve(fn) {
  const app = express();
  app.use(express.json());
  app.use("/contracts", contractsRouter);
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
  });
  try {
    await fn(`http://127.0.0.1:${server.address().port}/contracts`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("contract creation retains a direct-upload key and verifies property ownership", async (t) => {
  const originalStartSession = mongoose.startSession;
  const originalFlag = process.env.PROPERTY_DIRECT_UPLOADS_ENABLED;
  const files = require("../propertyManagement/services/propertyFiles");
  const originalSend = files.deps.send;
  const originalBucket = process.env.PROPERTY_S3_BUCKET;
  delete process.env.PROPERTY_DIRECT_UPLOADS_ENABLED;
  process.env.PROPERTY_S3_BUCKET = "test-bucket";
  const heads = [];
  const s3 = { missing: new Set(), forbidden: new Set(), override: null };
  files.deps.send = async (command) => {
    if (command.constructor.name !== "HeadObjectCommand") return {};
    heads.push(command.input.Key);
    if (s3.missing.has(command.input.Key)) {
      throw Object.assign(new Error("NotFound"), { name: "NotFound", $metadata: { httpStatusCode: 404 } });
    }
    if (s3.forbidden.has(command.input.Key)) {
      throw Object.assign(new Error("Forbidden"), { name: "403", $metadata: { httpStatusCode: 403 } });
    }
    return s3.override || headFor(command.input.Key);
  };
  let committed = 0;
  let aborted = 0;
  mongoose.startSession = async () => ({
    startTransaction() {},
    async commitTransaction() { committed += 1; },
    async abortTransaction() { aborted += 1; },
    endSession() {},
  });
  t.after(() => {
    mongoose.startSession = originalStartSession;
    files.deps.send = originalSend;
    if (originalFlag === undefined) delete process.env.PROPERTY_DIRECT_UPLOADS_ENABLED;
    else process.env.PROPERTY_DIRECT_UPLOADS_ENABLED = originalFlag;
    if (originalBucket === undefined) delete process.env.PROPERTY_S3_BUCKET;
    else process.env.PROPERTY_S3_BUCKET = originalBucket;
  });

  await serve(async (url) => {
    const create = (body) => fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const disabled = await create({ fileKey: "property-management/contracts/lease.pdf" });
    assert.equal(disabled.status, 503);
    assert.match((await disabled.json()).message, /disabled/i);
    const disabledUpdate = await fetch(`${url}/contract-1`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fileKey: "" }),
    });
    assert.equal(disabledUpdate.status, 503);
    const disabledMultipart = new FormData();
    disabledMultipart.append("fileKey", "property-management/contracts/lease.pdf");
    disabledMultipart.append("contractFile", new Blob(["pdf"], { type: "application/pdf" }), "lease.pdf");
    assert.equal((await fetch(url, { method: "POST", body: disabledMultipart })).status, 503);
    const disabledPatch = new FormData();
    disabledPatch.append("fileKey", "property-management/contracts/lease.pdf");
    assert.equal((await fetch(`${url}/contract-1`, { method: "PATCH", body: disabledPatch })).status, 503);
    assert.equal(contractRows.length, 0);

    const legacy = new FormData();
    legacy.append("propertyId", "property-1");
    legacy.append("tenantId", "tenant-1");
    legacy.append("contractFile", new Blob(["pdf"], { type: "application/pdf" }), "lease.pdf");
    assert.equal((await fetch(url, { method: "POST", body: legacy })).status, 201);
    assert.match(contractRows[0].file_url, /^property-management\/contracts\/.*\.pdf$/);
    const legacyUpdate = await fetch(`${url}/contract-1`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ amount: 20 }),
    });
    assert.equal(legacyUpdate.status, 200);
    assert.equal(contractRows[0].amount, 20);
    contractRows.length = 0;
    committed = 0;
    process.env.PROPERTY_DIRECT_UPLOADS_ENABLED = "true";
    const ownKey = directKey("contracts", "owner-1", "pdf");
    const response = await create({
      contractNumber: "CT-1",
      propertyId: "property-1",
      tenantId: "tenant-1",
      startDate: "2026-01-01",
      endDate: "2027-01-01",
      amount: 1000,
      status: "active",
      fileKey: ownKey,
    });
    assert.equal(response.status, 201);
    assert.equal(contractRows[0].file_url, ownKey);
    assert.equal(contractRows[0].tenant_id, "tenant-1");
    assert.equal(committed, 1);
    assert.deepEqual(heads, [ownKey], "the submitted key is verified against S3");
    const replacementKey = directKey("contracts", "owner-1", "pdf", "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d");
    const updated = await fetch(`${url}/contract-1`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fileKey: replacementKey }),
    });
    assert.equal(updated.status, 200);
    assert.equal(contractRows[0].file_url, replacementKey);

    const base = { propertyId: "property-1", tenantId: "tenant-1" };
    // Wrong folder, legacy (unbound) key shape, and path tricks are all rejected before S3.
    heads.length = 0;
    for (const fileKey of [
      directKey("payments", "owner-1", "pdf"),
      "property-management/contracts/lease.pdf",
      "property-management/contracts/owner-1/../owner-2/lease.pdf",
      directKey("contracts", "owner-1", "exe"),
    ]) {
      assert.equal((await create({ ...base, fileKey })).status, 400, fileKey);
    }
    assert.equal(heads.length, 0);
    // A key issued to a different account is refused.
    const foreignUserKey = await create({ ...base, fileKey: directKey("contracts", "owner-2", "pdf") });
    assert.equal(foreignUserKey.status, 403);
    assert.match((await foreignUserKey.json()).error, /not issued to this account/i);
    assert.equal(heads.length, 0);
    // The object must exist and match the presigned policy.
    const missingKey = directKey("contracts", "owner-1", "pdf", "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e");
    s3.missing.add(missingKey);
    const missing = await create({ ...base, fileKey: missingKey });
    assert.equal(missing.status, 400);
    assert.match((await missing.json()).error, /not found/i);
    // S3 answers HEAD on a missing key with 403 when the role lacks ListBucket.
    const forbiddenKey = directKey("contracts", "owner-1", "pdf", "3c4d5e6f-7a8b-4c9d-8e0f-2a3b4c5d6e7f");
    s3.forbidden.add(forbiddenKey);
    const forbidden = await create({ ...base, fileKey: forbiddenKey });
    assert.equal(forbidden.status, 400);
    assert.match((await forbidden.json()).error, /not found/i);
    for (const override of [
      { ContentType: "image/png", ContentLength: 2048, ServerSideEncryption: "AES256" },
      { ContentType: "application/pdf", ContentLength: 10 * 1024 * 1024 + 1, ServerSideEncryption: "AES256" },
      { ContentType: "application/pdf", ContentLength: 0, ServerSideEncryption: "AES256" },
      { ContentType: "application/pdf", ContentLength: 2048 },
    ]) {
      s3.override = override;
      const mismatch = await create({ ...base, fileKey: ownKey });
      assert.equal(mismatch.status, 400, JSON.stringify(override));
      assert.match((await mismatch.json()).error, /does not match/i);
    }
    s3.override = null;
    assert.equal(contractRows.length, 1);

    propertyOwnerId = "owner-2";
    const foreignPatch = await fetch(`${url}/contract-1`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ amount: 999 }),
    });
    assert.equal(foreignPatch.status, 403);
    assert.match((await foreignPatch.json()).error, /do not have access/i);
    const foreign = await create({ ...base, fileKey: ownKey });
    assert.equal(foreign.status, 403);
    assert.equal(contractRows.length, 1);
    assert.equal(aborted, 2);
  });
});
