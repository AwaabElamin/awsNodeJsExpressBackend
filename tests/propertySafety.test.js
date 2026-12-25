const assert = require("node:assert/strict");
const { test } = require("node:test");
const mongoose = require("mongoose");

function mock(name, exports) {
  const filename = require.resolve(name);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
}
const client = {};
let query;
let update;
let propertyOwner = "owner";
mock("../propertyManagement/models/Property", {
  db: { getClient: () => client },
  findOne: (value) => {
    query = value;
    const result = { lean: async () => ({ _id: "property", name: "Home", owner_id: propertyOwner, ownerships: [] }) };
    result.select = () => result;
    return result;
  },
  updateOne: async (filter, change, options) => {
    update = { filter, change, options };
    return { matchedCount: 1 };
  },
});
mock("../propertyManagement/models/User", {
  findOne: () => ({ select: () => ({ lean: async () => ({ _id: "owner" }) }) }),
});
const propertySafety = require("../lib/propertySafety");

test("property safety rejects self-reporting and applies hiding in the shared transaction", async () => {
  const original = mongoose.connection.getClient;
  mongoose.connection.getClient = () => client;
  try {
    const account = { _id: "account", email: "owner@example.test" };
    assert.equal((await propertySafety.getContactTarget("property", account)).ownerId, "account");
    assert.deepEqual(query.moderation_hidden, { $ne: true });
    assert.equal((await propertySafety.getMessageTarget("property")).name, "Home");
    assert.deepEqual(query.status.$in, ["شاغر", "Vacant"]);
    assert.deepEqual(query.moderation_hidden, { $ne: true });
    propertyOwner = "another-owner";
    assert.equal((await propertySafety.getContactTarget("property", account)).ownerId, undefined);
    const session = {};
    await propertySafety.setHiddenByIdAdmin("property", true, session);
    assert.deepEqual(update.change, { $set: { moderation_hidden: true } });
    assert.equal(update.options.session, session);
    mongoose.connection.getClient = () => ({});
    await assert.rejects(propertySafety.setHiddenByIdAdmin("property", false, session), /shared database client/);
  } finally { mongoose.connection.getClient = original; }
});
