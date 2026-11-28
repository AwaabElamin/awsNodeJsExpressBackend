const assert = require("node:assert/strict");
const { test } = require("node:test");
const express = require("express");

function mockModule(name, exports) {
  const filename = require.resolve(name);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
}

const store = { created: null, updated: null, existing: null };
const chain = (docs) => ({ populate: () => chain(docs), sort: async () => docs });

mockModule("../propertyManagement/middleware/auth", (req, res, next) => {
  req.userData = { userId: "owner-1", role: "owner" };
  next();
});
mockModule("../propertyManagement/models/Property", {
  create: async (doc) => { store.created = doc; return doc; },
  find: () => chain(store.existing ? [store.existing] : []),
  findById: async () => store.existing,
  findByIdAndUpdate: async (id, update) => { store.updated = { id, update }; return store.existing; },
  findByIdAndDelete: async () => null,
});
mockModule("../propertyManagement/models/Tenant", { findOne: async () => null });
mockModule("../propertyManagement/models/User", { findById: async () => ({ email: "x@example.test" }) });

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
  process.env.AUTOHUB_S3_BUCKET = "test-bucket";
  const puts = [];
  files.deps.send = async (command) => { puts.push(command.input); return {}; };
  files.deps.sign = async (command) => `https://signed.example.invalid/${command.input.Key}`;
  t.after(() => {
    files.deps.send = originalSend;
    files.deps.sign = originalSign;
    if (originalBucket === undefined) delete process.env.AUTOHUB_S3_BUCKET;
    else process.env.AUTOHUB_S3_BUCKET = originalBucket;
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
    assert.deepEqual(listed.imageUrls, [`https://signed.example.invalid/${puts[0].Key}`, "https://cdn.example.invalid/ext.jpg"]);
    assert.equal(listed.imageUrl, listed.imageUrls[0]);

    // Edit: client sends back keys (reordered, one removed) plus one new file.
    const patch = new FormData();
    patch.append("imageUrls", JSON.stringify(["https://cdn.example.invalid/ext.jpg"]));
    patch.append("images", new Blob([Buffer.from("webp")], { type: "image/webp" }), "three.webp");
    assert.equal((await fetch(`${base}/p1`, { method: "PATCH", body: patch })).status, 200);
    assert.equal(puts.length, 3);
    assert.deepEqual(store.updated.update.$set.image_urls, ["https://cdn.example.invalid/ext.jpg", puts[2].Key]);
    assert.equal(store.updated.update.$set.image_url, "https://cdn.example.invalid/ext.jpg");

    // Price-only edit leaves photos untouched.
    const priceOnly = new FormData();
    priceOnly.append("price", "1000");
    assert.equal((await fetch(`${base}/p1`, { method: "PATCH", body: priceOnly })).status, 200);
    assert.equal(store.updated.update.$set.image_urls, undefined);
    assert.equal(puts.length, 3);
  });
});
