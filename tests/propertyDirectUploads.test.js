const assert = require("node:assert/strict");
const { test } = require("node:test");
const express = require("express");

const identity = { userId: "owner-1", role: "owner" };
const property = { _id: "property-1", owner_id: "owner-1", ownerships: [] };
const tenant = { _id: "tenant-1", property_id: "property-1" };

function mockModule(name, exports) {
  const filename = require.resolve(name);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
}

mockModule("../propertyManagement/middleware/auth", (req, res, next) => {
  if (!req.headers.authorization) return res.status(401).json({ error: "Unauthorized" });
  req.userData = { ...identity };
  next();
});
mockModule("../propertyManagement/models/Property", {
  findById: async (id) => id === "property-1"
    ? property
    : { _id: id, owner_id: "owner-2", ownerships: [] },
});
mockModule("../propertyManagement/models/Tenant", {
  findById: async () => tenant,
  findOne: async () => tenant,
});
mockModule("../propertyManagement/models/User", {
  findById: async () => ({ email: "tenant@example.test" }),
});

const files = require("../propertyManagement/services/propertyFiles");
const uploadsRouter = require("../propertyManagement/routes/uploads");

async function serve(fn) {
  const app = express();
  app.use(express.json());
  app.use("/uploads", uploadsRouter);
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
  });
  try {
    await fn(`http://127.0.0.1:${server.address().port}/uploads/presign`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("direct property uploads are authorized and signed with private S3 constraints", async (t) => {
  const originalSign = files.deps.signUpload;
  const originalBucket = process.env.PROPERTY_S3_BUCKET;
  const originalFlag = process.env.PROPERTY_DIRECT_UPLOADS_ENABLED;
  const signedParams = [];
  delete process.env.PROPERTY_DIRECT_UPLOADS_ENABLED;
  process.env.PROPERTY_S3_BUCKET = "private-test-bucket";
  files.deps.signUpload = async (params) => {
    signedParams.push(params);
    return { url: "https://s3.example.invalid", fields: params.Fields };
  };
  t.after(() => {
    files.deps.signUpload = originalSign;
    if (originalBucket === undefined) delete process.env.PROPERTY_S3_BUCKET;
    else process.env.PROPERTY_S3_BUCKET = originalBucket;
    if (originalFlag === undefined) delete process.env.PROPERTY_DIRECT_UPLOADS_ENABLED;
    else process.env.PROPERTY_DIRECT_UPLOADS_ENABLED = originalFlag;
  });

  await serve(async (url) => {
    const request = (body) => fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer test" },
      body: JSON.stringify(body),
    });

    assert.equal((await fetch(url, { method: "POST" })).status, 401);
    for (const flag of [undefined, "false", "TRUE"]) {
      if (flag === undefined) delete process.env.PROPERTY_DIRECT_UPLOADS_ENABLED;
      else process.env.PROPERTY_DIRECT_UPLOADS_ENABLED = flag;
      const disabled = await request({ folder: "properties", contentType: "image/png", size: 1024 });
      assert.equal(disabled.status, 503);
      assert.match((await disabled.json()).message, /disabled/i);
      assert.equal(signedParams.length, 0);
    }
    process.env.PROPERTY_DIRECT_UPLOADS_ENABLED = "true";
    const propertyUpload = await request({
      folder: "properties",
      propertyId: "property-1",
      contentType: "image/png",
      size: 1024,
    });
    assert.equal(propertyUpload.status, 200);
    const result = (await propertyUpload.json()).data;
    assert.match(result.key, /^property-management\/properties\/owner-1\/[0-9a-f-]+\.png$/);
    assert.equal(signedParams[0].Bucket, "private-test-bucket");
    assert.equal(signedParams[0].Fields["Content-Type"], "image/png");
    assert.equal(signedParams[0].Fields["x-amz-server-side-encryption"], "AES256");
    assert.deepEqual(signedParams[0].Conditions[0], ["content-length-range", 1, 5 * 1024 * 1024]);
    assert.equal(signedParams[0].Expires, 300);

    const contractUpload = await request({
      folder: "contracts",
      propertyId: "property-1",
      contentType: "application/pdf",
      size: 1024,
    });
    assert.equal(contractUpload.status, 200);
    assert.match((await contractUpload.json()).data.key, /^property-management\/contracts\/owner-1\//);

    identity.role = "owner";
    const foreign = await request({
      folder: "properties",
      propertyId: "foreign-property",
      contentType: "image/jpeg",
      size: 100,
    });
    assert.equal(foreign.status, 403);
    assert.equal(signedParams.length, 2);

    const unsupported = await request({
      folder: "properties",
      contentType: "image/gif",
      size: 100,
    });
    assert.equal(unsupported.status, 400);
    const oversized = await request({
      folder: "contracts",
      propertyId: "property-1",
      contentType: "application/pdf",
      size: 10 * 1024 * 1024 + 1,
    });
    assert.equal(oversized.status, 400);
    assert.equal(signedParams.length, 2);

    identity.role = "support";
    const unsupportedRole = await request({
      folder: "properties",
      contentType: "image/png",
      size: 100,
    });
    assert.equal(unsupportedRole.status, 403);
    assert.equal(signedParams.length, 2);

    identity.role = "tenant";
    const foreignPayment = await request({
      folder: "payments",
      tenantId: "tenant-1",
      propertyId: "foreign-property",
      contentType: "application/pdf",
      size: 1024,
    });
    assert.equal(foreignPayment.status, 403);
    assert.equal(signedParams.length, 2);

    const payment = await request({
      folder: "payments",
      tenantId: "tenant-1",
      contentType: "application/pdf",
      size: 1024,
    });
    assert.equal(payment.status, 200);
    assert.match((await payment.json()).data.key, /^property-management\/payments\/owner-1\//);

    const contractDenied = await request({
      folder: "contracts",
      propertyId: "property-1",
      contentType: "application/pdf",
      size: 1024,
    });
    assert.equal(contractDenied.status, 403);
    const voucherDenied = await request({
      folder: "vouchers",
      contentType: "application/pdf",
      size: 1024,
    });
    assert.equal(voucherDenied.status, 403);
  });
});
