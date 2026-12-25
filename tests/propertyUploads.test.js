const assert = require("node:assert/strict");
const { test } = require("node:test");
const express = require("express");

function mockModule(name, exports) {
  const filename = require.resolve(name);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
}

const store = { created: null, updated: null, existing: null, deleted: null, race: false, admin: false, manager: false };
const chain = (docs) => ({ populate: () => chain(docs), sort: async () => docs });

mockModule("../propertyManagement/middleware/auth", (req, res, next) => {
  req.userData = { userId: "owner-1", role: store.admin ? "admin" : store.manager ? "manager" : "owner" };
  req.companyAdmin = store.admin;
  next();
});
mockModule("../propertyManagement/models/Property", {
  create: async (doc) => { store.created = doc; return doc; },
  find: () => chain(store.existing ? [store.existing] : []),
  findById: async () => store.existing,
  findByIdAndUpdate: async (id, update) => { store.updated = { id, update }; return store.existing; },
  findOneAndUpdate: async (filter, update) => {
    store.updated = { id: filter.$and[0]._id, filter, update };
    return store.race ? null : store.existing;
  },
  findByIdAndDelete: async (id) => { store.deleted = id; return store.existing; },
});
mockModule("../propertyManagement/models/Tenant", { findOne: async () => null });
mockModule("../propertyManagement/models/User", {
  findById: async () => ({ email: "x@example.test" }),
  find: () => ({ select: async () => [{ _id: "0123456789abcdef01234567", name: "New owner" }] }),
});

const files = require("../propertyManagement/services/propertyFiles");
const propertiesRouter = require("../propertyManagement/routes/properties");

async function serve(fn) {
  const app = express();
  app.use("/properties", propertiesRouter);
  app.use((err, req, res, next) => res.status(400).json({ error: err.message }));
  const server = await new Promise((resolve) => { const l = app.listen(0, "127.0.0.1", () => resolve(l)); });
  try { await fn(`http://127.0.0.1:${server.address().port}/properties`); }
  finally { await new Promise((resolve) => server.close(resolve)); }
}

test("property uploads go to S3 and responses expose signed URLs plus retainable keys", async (t) => {
  const originalSend = files.deps.send;
  const originalSign = files.deps.sign;
  const originalBucket = process.env.AUTOHUB_S3_BUCKET;
  const originalFlag = process.env.PROPERTY_DIRECT_UPLOADS_ENABLED;
  delete process.env.PROPERTY_DIRECT_UPLOADS_ENABLED;
  process.env.AUTOHUB_S3_BUCKET = "test-bucket";
  const puts = [];
  const heads = [];
  const missingKeys = new Set();
  files.deps.send = async (command) => {
    if (command.constructor.name === "HeadObjectCommand") {
      heads.push(command.input.Key);
      if (missingKeys.has(command.input.Key)) {
        throw Object.assign(new Error("NotFound"), { name: "NotFound", $metadata: { httpStatusCode: 404 } });
      }
      return { ContentType: "image/png", ContentLength: 512, ServerSideEncryption: "AES256" };
    }
    puts.push(command.input);
    return {};
  };
  files.deps.sign = async (command) => `https://signed.example.invalid/${command.input.Key}`;
  t.after(() => {
    files.deps.send = originalSend;
    files.deps.sign = originalSign;
    if (originalBucket === undefined) delete process.env.AUTOHUB_S3_BUCKET;
    else process.env.AUTOHUB_S3_BUCKET = originalBucket;
    if (originalFlag === undefined) delete process.env.PROPERTY_DIRECT_UPLOADS_ENABLED;
    else process.env.PROPERTY_DIRECT_UPLOADS_ENABLED = originalFlag;
  });

  await serve(async (base) => {
    const form = new FormData();
    form.append("name", "Villa");
    form.append("address", "Khartoum");
    form.append("imageUrls", JSON.stringify(["https://cdn.example.invalid/ext.jpg"]));
    form.append("images", new Blob([Buffer.from("png-1")], { type: "image/png" }), "one.png");
    form.append("images", new Blob([Buffer.from("jpg-2")], { type: "image/jpeg" }), "two.jpg");
    const created = await fetch(base, { method: "POST", body: form });
    assert.equal(created.status, 201);
    assert.equal(puts.length, 2);
    assert.equal(puts[0].Bucket, "test-bucket");
    assert.ok(Buffer.isBuffer(puts[0].Body) && puts[0].Body.length === 5);
    assert.match(puts[0].Key, /^property-management\/properties\/.*\.png$/);
    assert.match(puts[1].Key, /^property-management\/properties\/.*\.jpg$/);
    assert.deepEqual(store.created.image_urls, ["https://cdn.example.invalid/ext.jpg", puts[0].Key, puts[1].Key]);
    assert.equal(store.created.image_url, "https://cdn.example.invalid/ext.jpg");
    assert.equal(store.created.owner_id, "owner-1");
    const ownerAssignment = new FormData();
    ownerAssignment.append("ownerships", JSON.stringify([{ ownerId: "0123456789abcdef01234567", percentage: 100 }]));
    assert.equal((await fetch(base, { method: "POST", body: ownerAssignment })).status, 403);
    store.manager = true;
    assert.equal((await fetch(base, { method: "POST", body: new FormData() })).status, 403);
    store.manager = false;

    // Rejected types never reach S3.
    const bad = new FormData();
    bad.append("images", new Blob([Buffer.from("gif")], { type: "image/gif" }), "x.gif");
    assert.equal((await fetch(base, { method: "POST", body: bad })).status, 400);
    assert.equal(puts.length, 2);

    store.existing = {
      _id: "p1", name: "Villa", image_url: "/uploads/dead.jpg",
      image_urls: ["/uploads/dead.jpg", puts[0].Key, "https://cdn.example.invalid/ext.jpg"],
      owner_id: { _id: "owner-1", name: "Owner" }, ownerships: [],
    };
    const [listed] = await (await fetch(base)).json();
    assert.deepEqual(listed.imageKeys, [puts[0].Key, "https://cdn.example.invalid/ext.jpg"]);
    assert.deepEqual(listed.allImageKeys, ["/uploads/dead.jpg", puts[0].Key, "https://cdn.example.invalid/ext.jpg"]);
    assert.deepEqual(listed.imageUrls, [`https://signed.example.invalid/${puts[0].Key}`, "https://cdn.example.invalid/ext.jpg"]);
    assert.equal(listed.imageUrl, listed.imageUrls[0]);

    store.manager = true;
    const unchangedOwners = new FormData();
    unchangedOwners.append("ownerships", JSON.stringify([{ ownerId: "owner-1", percentage: 100 }]));
    assert.equal((await fetch(`${base}/p1`, { method: "PATCH", body: unchangedOwners })).status, 200);
    assert.equal(store.updated.update.$set.ownerships, undefined);
    const reassignment = new FormData();
    reassignment.append("ownerships", JSON.stringify([{ ownerId: "0123456789abcdef01234567", percentage: 100 }]));
    assert.equal((await fetch(`${base}/p1`, { method: "PATCH", body: reassignment })).status, 403);
    const rawReassignment = new FormData();
    rawReassignment.append("owner_id", "0123456789abcdef01234567");
    assert.equal((await fetch(`${base}/p1`, { method: "PATCH", body: rawReassignment })).status, 403);
    const dottedReassignment = new FormData();
    dottedReassignment.append("ownerships.0.ownerId", "0123456789abcdef01234567");
    assert.equal((await fetch(`${base}/p1`, { method: "PATCH", body: dottedReassignment })).status, 403);
    const moderationOverride = new FormData();
    moderationOverride.append("moderation_hidden", "false");
    assert.equal((await fetch(`${base}/p1`, { method: "PATCH", body: moderationOverride })).status, 403);
    store.manager = false;
    assert.equal((await fetch(`${base}/p1`, { method: "PATCH", body: rawReassignment })).status, 403);

    // Edit: client sends back keys (reordered, one removed) plus one new file.
    const patch = new FormData();
    patch.append("imageUrls", JSON.stringify([puts[0].Key, "https://cdn.example.invalid/ext.jpg"]));
    patch.append("images", new Blob([Buffer.from("webp")], { type: "image/webp" }), "three.webp");
    assert.equal((await fetch(`${base}/p1`, { method: "PATCH", body: patch })).status, 200);
    assert.equal(puts.length, 3);
    assert.deepEqual(store.updated.update.$set.image_urls, [puts[0].Key, "https://cdn.example.invalid/ext.jpg", puts[2].Key]);
    assert.equal(store.updated.update.$set.image_url, puts[0].Key);

    // Price-only edit leaves photos untouched.
    const priceOnly = new FormData();
    priceOnly.append("price", "1000");
    priceOnly.append("subType", "");
    assert.equal((await fetch(`${base}/p1`, { method: "PATCH", body: priceOnly })).status, 200);
    assert.equal(store.updated.update.$set.image_urls, undefined);
    assert.equal(store.updated.update.$set.sub_type, "");
    assert.equal(puts.length, 3);

    // A mobile gallery edit preserves unresolved legacy paths and rejects stale revisions.
    const safeEdit = new FormData();
    safeEdit.append("expectedImageUrls", JSON.stringify(store.existing.image_urls));
    safeEdit.append("imageUrls", JSON.stringify(["/uploads/dead.jpg", puts[0].Key]));
    assert.equal((await fetch(`${base}/p1`, { method: "PATCH", body: safeEdit })).status, 200);
    assert.deepEqual(store.updated.update.$set.image_urls, ["/uploads/dead.jpg", puts[0].Key]);
    assert.deepEqual(store.updated.filter.$and[1].image_urls, store.existing.image_urls);
    store.race = true;
    assert.equal((await fetch(`${base}/p1`, { method: "PATCH", body: safeEdit })).status, 409);
    store.race = false;
    const stale = new FormData();
    stale.append("expectedImageUrls", JSON.stringify(["stale"]));
    stale.append("imageUrls", "[]");
    stale.append("images", new Blob([Buffer.from("webp")], { type: "image/webp" }), "stale.webp");
    assert.equal((await fetch(`${base}/p1`, { method: "PATCH", body: stale })).status, 409);
    assert.equal(puts.length, 3);

    // Gallery keys are bound: stored keys must already be on the record, and any
    // other key must be a direct upload issued to the caller that exists in S3.
    const ownKey = "property-management/properties/owner-1/0f7d5c9e-6f2b-4a7e-9c1d-2b3a4c5d6e7f.png";
    const otherUserKey = "property-management/properties/owner-2/0f7d5c9e-6f2b-4a7e-9c1d-2b3a4c5d6e7f.png";
    const patchWith = (keys) => {
      const form = new FormData();
      form.append("imageUrls", JSON.stringify(keys));
      return fetch(`${base}/p1`, { method: "PATCH", body: form });
    };
    store.updated = null;
    // A legacy-shaped stored key that is not on this record cannot be attached.
    assert.equal((await patchWith([puts[0].Key, "property-management/properties/stolen.png"])).status, 400);
    // Direct keys are refused while the feature is off, before touching S3.
    assert.equal((await patchWith([puts[0].Key, ownKey])).status, 503);
    assert.equal(heads.length, 0);
    process.env.PROPERTY_DIRECT_UPLOADS_ENABLED = "true";
    assert.equal((await patchWith([puts[0].Key, otherUserKey])).status, 403);
    assert.equal(heads.length, 0);
    const missingKey = "property-management/properties/owner-1/1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d.png";
    missingKeys.add(missingKey);
    const missing = await patchWith([puts[0].Key, missingKey]);
    assert.equal(missing.status, 400);
    assert.match((await missing.json()).error, /not found/i);
    assert.deepEqual(heads, [missingKey]);
    assert.equal(store.updated, null);
    assert.equal((await patchWith([puts[0].Key, ownKey, "https://cdn.example.invalid/new.jpg"])).status, 400);
    assert.equal((await patchWith([puts[0].Key, ownKey, "https://cdn.example.invalid/ext.jpg"])).status, 200);
    assert.equal(heads.at(-1), ownKey);
    assert.deepEqual(store.updated.update.$set.image_urls, [puts[0].Key, ownKey, "https://cdn.example.invalid/ext.jpg"]);

    // Creating a property accepts only the caller's own direct keys (plus external URLs).
    const createWith = (keys) => {
      const form = new FormData();
      form.append("name", "Flat");
      form.append("imageUrls", JSON.stringify(keys));
      return fetch(base, { method: "POST", body: form });
    };
    assert.equal((await createWith([puts[0].Key])).status, 400, "existing stored keys belong to another record");
    assert.equal((await createWith([otherUserKey])).status, 403);
    store.created = null;
    assert.equal((await createWith([ownKey, "https://cdn.example.invalid/new.jpg"])).status, 400);
    assert.equal((await createWith([ownKey])).status, 201);
    assert.deepEqual(store.created.image_urls, [ownKey]);

    // Administrator ownership edits are validated and guarded against concurrent changes.
    const ownerForm = () => {
      const form = new FormData();
      form.append("expectedOwnership", JSON.stringify({ ownerId: "owner-1", ownerships: [] }));
      form.append("ownerships", JSON.stringify([{ ownerId: "0123456789abcdef01234567", percentage: 100 }]));
      return form;
    };
    assert.equal((await fetch(`${base}/p1`, { method: "PATCH", body: ownerForm() })).status, 403);
    store.admin = true;
    assert.equal((await fetch(`${base}/p1`, { method: "PATCH", body: ownerForm() })).status, 200);
    assert.equal(store.updated.update.$set.owner_id, "0123456789abcdef01234567");
    assert.equal(store.updated.update.$set.ownerships[0].ownerName, "New owner");
    const invalidOwner = new FormData();
    invalidOwner.append("expectedOwnership", JSON.stringify({ ownerId: "owner-1", ownerships: [] }));
    invalidOwner.append("ownerships", JSON.stringify([{ ownerId: "ffffffffffffffffffffffff", percentage: 100 }]));
    assert.equal((await fetch(`${base}/p1`, { method: "PATCH", body: invalidOwner })).status, 400);
    const staleOwner = new FormData();
    staleOwner.append("expectedOwnership", JSON.stringify({ ownerId: "someone-else", ownerships: [] }));
    staleOwner.append("ownerships", JSON.stringify([{ ownerId: "0123456789abcdef01234567", percentage: 100 }]));
    assert.equal((await fetch(`${base}/p1`, { method: "PATCH", body: staleOwner })).status, 409);
    store.race = true;
    assert.equal((await fetch(`${base}/p1`, { method: "PATCH", body: ownerForm() })).status, 409);
    store.race = false;
    store.admin = false;

    // A foreign owner cannot patch or delete the property.
    store.existing.owner_id = { _id: "owner-2", name: "Other owner" };
    store.existing.ownerships = [];
    store.deleted = null;
    assert.equal((await patchWith([puts[0].Key])).status, 403);
    assert.equal((await fetch(`${base}/p1`, { method: "DELETE" })).status, 403);
    assert.equal(store.deleted, null);
    store.existing.owner_id = { _id: "owner-1", name: "Owner" };
    assert.equal((await fetch(`${base}/p1`, { method: "DELETE" })).status, 200);
    assert.equal(store.deleted, "p1");
  });
});
