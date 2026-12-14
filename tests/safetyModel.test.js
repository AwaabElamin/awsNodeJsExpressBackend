const assert = require('node:assert/strict');
const { test } = require('node:test');
const mongoose = require('mongoose');
const Safety = require('../models/safety');
const Pair = mongoose.model('SafetyPair');

test('block pair is symmetric, persisted per blocker, and send checks it in the write transaction', async () => {
    const a = new mongoose.Types.ObjectId();
    const b = new mongoose.Types.ObjectId();
    const original = {
        startSession: mongoose.connection.startSession,
        updateOne: Pair.updateOne,
        findById: Pair.findById,
        findOneAndUpdate: Pair.findOneAndUpdate
    };
    const data = new Map();
    const session = {
        withTransaction: async (fn) => fn(),
        endSession: async () => {}
    };
    mongoose.connection.startSession = async () => session;
    Pair.updateOne = async (filter, update) => {
        const ids = data.get(filter._id) || [];
        if (update.$addToSet && !ids.some(id => String(id) === String(update.$addToSet.blockedBy))) ids.push(update.$addToSet.blockedBy);
        if (update.$pull) data.set(filter._id, ids.filter(id => String(id) !== String(update.$pull.blockedBy)));
        else data.set(filter._id, ids);
    };
    Pair.findById = (id) => ({ lean: async () => data.has(id) ? { blockedBy: data.get(id) } : null });
    Pair.findOneAndUpdate = (filter, update, options) => {
        assert.equal(options.session, session);
        assert.equal(update.$inc.revision, 1);
        if (!data.has(filter._id)) data.set(filter._id, []);
        return { lean: async () => ({ blockedBy: data.get(filter._id) }) };
    };
    try {
        let writes = 0;
        const write = async (received) => { assert.equal(received, session); writes++; return 'sent'; };
        assert.equal(await Safety.send(a, b, write), 'sent');
        await Safety.setBlock(b, a, true);
        assert.equal(await Safety.isBlockedBy(b, a), true);
        assert.equal(await Safety.isBlockedBy(a, b), false);
        await assert.rejects(Safety.send(a, b, write), { code: 'SAFETY_BLOCKED' });
        await assert.rejects(Safety.send(b, a, write), { code: 'SAFETY_BLOCKED' });
        await Safety.setBlock(a, b, true);
        await Safety.setBlock(b, a, false);
        await assert.rejects(Safety.send(a, b, write), { code: 'SAFETY_BLOCKED' });
        await Safety.setBlock(a, b, false);
        assert.equal(await Safety.send(b, a, write), 'sent');
        assert.equal(writes, 2);
        await assert.rejects(Safety.send(a, a, write), { code: 'SAFETY_BLOCKED' });
    } finally {
        mongoose.connection.startSession = original.startSession;
        Pair.updateOne = original.updateOne;
        Pair.findById = original.findById;
        Pair.findOneAndUpdate = original.findOneAndUpdate;
    }
});
