const assert = require('node:assert/strict');
const { test } = require('node:test');
const mongoose = require('mongoose');
const users = require('../models/users');
const conversations = require('../models/propertyConversation');

test('property messaging resolves only the active configured admin and locks both accounts in the transaction', async () => {
    const User = mongoose.model('User');
    const originalFindOne = User.findOne;
    const originalUpdateOne = User.updateOne;
    const calls = [];
    let matched = 1;
    User.findOne = (filter) => {
        calls.push({ filter });
        return { select: () => ({ lean: async () => ({ _id: 'admin' }) }) };
    };
    User.updateOne = async (filter, update, options) => {
        calls.push({ filter, update, options });
        return { matchedCount: matched };
    };
    const session = {};
    try {
        await users.findPropertyMessagingAdmin();
        assert.equal(calls[0].filter.username, 'admin');
        assert.equal(calls[0].filter.role, 'Admin');
        assert.deepEqual(calls[0].filter.isActive, { $ne: false });
        await users.lockPropertyMessagingAccounts('admin', 'visitor', session);
        assert.equal(calls[1].filter.role, 'Admin');
        assert.equal(calls[1].filter.username, 'admin');
        assert.equal(calls[1].options.session, session);
        assert.equal(calls[2].filter._id, 'visitor');
        assert.deepEqual(calls[2].filter.deletionPending, { $ne: true });
        assert.equal(calls[2].options.session, session);
        matched = 0;
        await assert.rejects(users.lockPropertyMessagingAccounts('admin', 'visitor', session),
            error => error.code === 'ACCOUNT_UNAVAILABLE');
    } finally {
        User.findOne = originalFindOne;
        User.updateOne = originalUpdateOne;
    }
});

test('property inboxes and message updates are scoped to the participant', async () => {
    const Model = mongoose.model('PropertyConversation');
    const originalFind = Model.find;
    const originalUpdate = Model.findOneAndUpdate;
    const calls = [];
    const chain = { sort: () => chain, lean: async () => [] };
    Model.find = (filter) => { calls.push({ filter }); return chain; };
    Model.findOneAndUpdate = (filter, update, options) => {
        calls.push({ filter, update, options });
        return { lean: async () => ({}) };
    };
    const session = {};
    try {
        await conversations.listForVisitor({ _id: 'visitor' });
        await conversations.listForOwner('admin');
        await conversations.readForAccount('thread', { _id: 'visitor' });
        await conversations.markOwnerRead('thread', 'admin');
        await conversations.appendForAccount('thread', { _id: 'visitor' }, 'Hello', session);
        await conversations.appendOwnerMessage('thread', 'admin', 'Reply', session);
        assert.deepEqual(calls[0].filter, { visitorId: 'visitor' });
        assert.deepEqual(calls[1].filter, { ownerId: 'admin' });
        assert.deepEqual(calls[2].filter, { _id: 'thread', visitorId: 'visitor' });
        assert.deepEqual(calls[3].filter, { _id: 'thread', ownerId: 'admin' });
        assert.deepEqual(calls[4].filter, { _id: 'thread', visitorId: 'visitor' });
        assert.deepEqual(calls[5].filter, { _id: 'thread', ownerId: 'admin' });
        assert.equal(calls[4].options.session, session);
        assert.equal(calls[5].options.session, session);
    } finally {
        Model.find = originalFind;
        Model.findOneAndUpdate = originalUpdate;
    }
});
