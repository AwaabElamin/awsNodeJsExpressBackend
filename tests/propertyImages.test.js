const assert = require("node:assert/strict");
const { test } = require("node:test");
const files = require("../propertyManagement/services/propertyFiles");
const {
  MAX_PROPERTY_IMAGES,
  collectImageUrls,
  formatImages,
  parseRetainedUrls,
  mergeImageUrls,
} = require("../propertyManagement/services/propertyImages");

const K = (name) => `${files.KEY_PREFIX}properties/${name}`;

test("collectImageUrls prefers the gallery and falls back to the legacy cover", () => {
  assert.deepEqual(
    collectImageUrls({ image_url: K("old.jpg"), image_urls: [K("a.jpg"), K("b.jpg")] }),
    [K("a.jpg"), K("b.jpg")]
  );
  assert.deepEqual(collectImageUrls({ image_url: K("old.jpg"), image_urls: [] }), [K("old.jpg")]);
  assert.deepEqual(collectImageUrls({ image_url: K("old.jpg") }), [K("old.jpg")]);
  assert.deepEqual(collectImageUrls({}), []);
});

test("parseRetainedUrls accepts a JSON array, a single value, or nothing", () => {
  assert.equal(parseRetainedUrls(undefined), null);
  assert.deepEqual(parseRetainedUrls(""), []);
  assert.deepEqual(parseRetainedUrls("[]"), []);
  assert.deepEqual(parseRetainedUrls(`["${K("a.jpg")}","${K("b.jpg")}"]`), [K("a.jpg"), K("b.jpg")]);
  assert.deepEqual(parseRetainedUrls(K("a.jpg")), [K("a.jpg")]);
  assert.deepEqual(parseRetainedUrls('{"not":"an array"}'), []);
});

test("mergeImageUrls keeps client order, appends stored keys, dedupes, and rejects unsafe values", () => {
  const stored = [K("new-1.jpg"), K("new-2.png")];
  assert.deepEqual(
    mergeImageUrls(
      [K("b.jpg"), ` ${K("a.jpg")} `, K("b.jpg"), "javascript:alert(1)", 42, "ftp://x/y.jpg", "/uploads/legacy.jpg", "property-management/../etc"],
      stored
    ),
    [K("b.jpg"), K("a.jpg"), ...stored]
  );
  assert.deepEqual(mergeImageUrls(["https://images.example.invalid/x.jpg"], []), ["https://images.example.invalid/x.jpg"]);
  assert.deepEqual(mergeImageUrls(null, []), []);
});

test("mergeImageUrls caps the gallery at the maximum size", () => {
  const retained = Array.from({ length: MAX_PROPERTY_IMAGES }, (_, i) => K(`r-${i}.jpg`));
  const merged = mergeImageUrls(retained, [K("extra.jpg")]);
  assert.equal(merged.length, MAX_PROPERTY_IMAGES);
  assert.equal(merged.includes(K("extra.jpg")), false);
});

test("storeFile uploads to the property prefix and formatImages signs keys while dropping dead legacy paths", async (t) => {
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

  const key = await files.storeFile("properties", {
    buffer: Buffer.from("png"), mimetype: "image/png", originalname: "x.PNG",
  });
  assert.match(key, /^property-management\/properties\/[0-9a-f-]{36}\.png$/);
  assert.equal(puts[0].Bucket, "test-bucket");
  assert.equal(puts[0].Key, key);
  assert.equal(puts[0].ContentType, "image/png");
  assert.equal(puts[0].ServerSideEncryption, "AES256");
  const pdfKey = await files.storeFile("contracts", {
    buffer: Buffer.from("pdf"), mimetype: "application/pdf", originalname: "lease.pdf",
  });
  assert.match(pdfKey, /^property-management\/contracts\/.*\.pdf$/);
  await assert.rejects(() => files.storeFile("properties", { buffer: Buffer.alloc(0), mimetype: "image/png" }), /empty/);
  await assert.rejects(() => files.storeFile("../escape", { buffer: Buffer.from("x"), mimetype: "image/png" }), /folder/);

  assert.equal(files.isStoredKey(key), true);
  assert.equal(files.isStoredKey("property-management/../x"), false);
  assert.equal(files.isStoredKey("/uploads/old.jpg"), false);
  assert.equal(await files.resolveFileUrl("/uploads/old.jpg"), "");
  assert.equal(await files.resolveFileUrl("https://cdn.example.invalid/a.jpg"), "https://cdn.example.invalid/a.jpg");

  const formatted = await formatImages({
    image_url: "/uploads/dead.jpg",
    image_urls: ["/uploads/dead.jpg", key, "https://cdn.example.invalid/a.jpg"],
  });
  assert.deepEqual(formatted, {
    imageUrl: `https://signed.example.invalid/${key}`,
    imageUrls: [`https://signed.example.invalid/${key}`, "https://cdn.example.invalid/a.jpg"],
    imageKeys: [key, "https://cdn.example.invalid/a.jpg"],
  });
  assert.deepEqual(await formatImages({ image_url: "/uploads/dead.jpg" }), { imageUrl: "", imageUrls: [], imageKeys: [] });
});
