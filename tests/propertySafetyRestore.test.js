const assert = require("node:assert/strict");
const { test } = require("node:test");
const mongoose = require("mongoose");
const safety = require("../models/safety");

test("restoring a property closes all hide decisions for that property in the same transaction", async () => {
  const Report = mongoose.model("SafetyReport");
  const originalFind = Report.findOneAndUpdate;
  const originalUpdate = Report.updateMany;
  const session = {};
  const targetId = new mongoose.Types.ObjectId();
  let update;
  Report.findOneAndUpdate = (_filter, _change, options) => ({
    lean: async () => {
      assert.equal(options.session, session);
      return { targetId };
    },
  });
  Report.updateMany = async (filter, change, options) => { update = { filter, change, options }; };
  try {
    await safety.restoreReport(new mongoose.Types.ObjectId(), "admin@example.invalid", session);
    assert.equal(update.options.session, session);
    assert.equal(update.filter.targetId, targetId);
    assert.equal(update.filter.action, "hide_listing");
    assert.equal(update.change.$set.action, "restore_listing");
  } finally {
    Report.findOneAndUpdate = originalFind;
    Report.updateMany = originalUpdate;
  }
});
