const assert = require("node:assert/strict");
const { test } = require("node:test");
const express = require("express");

function mock(name, exports) {
  const filename = require.resolve(name);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
}

let query;
let created = false;
mock("../propertyManagement/models/Property", {
  find: (value) => { query = value; return { sort: async () => [] }; },
  findById: async () => ({ status: "Vacant", moderation_hidden: true }),
});
mock("../propertyManagement/models/Inquiry", { create: async () => { created = true; } });
const router = require("../propertyManagement/routes/public");

test("hidden properties are excluded from public listings, details and inquiries", async () => {
  const app = express();
  app.use(express.json());
  app.use("/public", router);
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
  });
  try {
    const base = `http://127.0.0.1:${server.address().port}/public`;
    assert.equal((await fetch(`${base}/properties`)).status, 200);
    assert.deepEqual(query.moderation_hidden, { $ne: true });
    assert.equal((await fetch(`${base}/properties/0123456789abcdef01234567`)).status, 404);
    const response = await fetch(`${base}/inquiries`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ propertyId: "0123456789abcdef01234567", name: "Visitor", email: "v@example.test", message: "Hello" }),
    });
    assert.equal(response.status, 404);
    assert.equal(created, false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
