const assert = require('node:assert/strict');
const { test } = require('node:test');
const mongoose = require('mongoose');
const express = require('express');
const policy = require('../lib/contentPolicy');

function mock(name, exports) {
    const filename = require.resolve(name);
    require.cache[filename] = { id: filename, filename, loaded: true, exports };
}
const ids = Object.fromEntries(['admin', 'visitor', 'stranger', 'property', 'thread', 'report']
    .map(name => [name, new mongoose.Types.ObjectId()]));
const actors = Object.fromEntries(['admin', 'visitor', 'stranger', 'unaccepted'].map(name => [name, {
    _id: ids[name === 'unaccepted' ? 'visitor' : name],
    role: name === 'admin' ? 'Admin' : 'Client',
    email: `${name}@example.invalid`, firstname: 'Test', lastname: 'Person',
    contentPolicyVersion: name === 'unaccepted' ? '' : policy.version
}]));
let thread;
let report;
const blocked = new Set();
const store = {
    createConversation: async data => { thread = { ...data, _id: ids.thread }; return thread; },
    getByIdAdmin: async id => thread && String(id) === String(ids.thread) ? thread : null,
    listForVisitor: async account => thread && String(account._id) === String(thread.visitorId) ? [thread] : [],
    listForOwner: async id => thread && String(id) === String(thread.ownerId) ? [thread] : [],
    readForAccount: async (id, account) => thread && String(id) === String(ids.thread) &&
        String(account._id) === String(thread.visitorId) ? thread : null,
    markOwnerRead: async (id, owner) => thread && String(id) === String(ids.thread) &&
        String(owner) === String(thread.ownerId) ? thread : null,
    appendForAccount: async (_id, _account, body) => {
        thread.messages.push({ sender: 'visitor', body });
        return thread;
    },
    appendOwnerMessage: async (_id, _owner, body) => {
        thread.messages.push({ sender: 'owner', body });
        return thread;
    }
};
mock('../middleware/requireAutoUser', (req, res, next) => {
    const actor = actors[String(req.headers.authorization || '').replace('Bearer ', '')];
    if (!actor) return res.status(401).json({ status: 'fail', message: 'Authentication required.' });
    req.account = actor;
    return next();
});
mock('../models/users', {
    findPropertyMessagingAdmin: async () => ({ _id: ids.admin }),
    lockPropertyMessagingAccounts: async () => {}
});
mock('../models/propertyConversation', store);
mock('../models/autoMessage', {});
mock('../models/groceryMessage', {});
mock('../models/autoUsedCar', {});
mock('../models/groceryProduct', {});
mock('../lib/autoHubS3', {});
mock('../lib/propertySafety', { getMessageTarget: async () => ({ _id: ids.property, name: 'Home' }) });
mock('../models/safety', {
    send: async (first, second, write) => {
        if (blocked.has(String(first)) || blocked.has(String(second))) {
            const error = new Error('Blocked');
            error.code = 'SAFETY_BLOCKED';
            throw error;
        }
        return write({});
    },
    setBlock: async (actor, _other, value) => value ? blocked.add(String(actor)) : blocked.delete(String(actor)),
    isBlockedBy: async actor => blocked.has(String(actor)),
    createReport: async data => { report = data; return { _id: ids.report }; }
});

test('mocked HTTP flow covers consent, both inboxes, reports, blocking and participant isolation', async () => {
    const app = express();
    app.use(express.json());
    app.use('/property-messaging', require('../routes/propertyMessages'));
    app.use('/safety', require('../routes/safety'));
    const server = await new Promise(resolve => {
        const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });
    const origin = `http://127.0.0.1:${server.address().port}`;
    const request = async (path, actor, method = 'GET', body) => {
        const response = await fetch(`${origin}${path}`, {
            method, headers: { Authorization: `Bearer ${actor}`, 'Content-Type': 'application/json' },
            ...(body ? { body: JSON.stringify(body) } : {})
        });
        return { status: response.status, body: await response.json() };
    };
    const start = { propertyId: String(ids.property), message: 'Hello' };
    try {
        assert.equal((await request('/property-messaging/conversations', 'unaccepted', 'POST', start)).status, 428);
        assert.equal((await request('/property-messaging/conversations', 'visitor', 'POST', start)).status, 201);
        const visitorList = await request('/property-messaging/conversations', 'visitor');
        assert.equal(visitorList.body.data.length, 1);
        assert.equal(visitorList.body.data[0].ownerId, undefined);
        assert.equal((await request('/property-messaging/messages/inbox', 'visitor')).status, 403);
        assert.equal((await request('/property-messaging/messages/inbox', 'admin')).body.data.length, 1);
        const ownerReply = `/property-messaging/messages/inbox/${ids.thread}/reply`;
        const visitorReply = `/property-messaging/conversations/${ids.thread}/messages`;
        assert.equal((await request(ownerReply, 'admin', 'POST', { message: 'Hello back' })).status, 200);
        assert.equal((await request(visitorReply, 'stranger', 'POST', { message: 'Intrusion' })).status, 404);
        assert.equal((await request(visitorReply, 'visitor', 'POST', { message: 'Thanks' })).status, 200);
        assert.equal((await request('/safety/property/reports', 'visitor', 'POST',
            { kind: 'conversation', targetId: String(ids.thread), reason: 'Abuse' })).status, 201);
        assert.equal(String(report.reportedUserId), String(ids.admin));
        const block = `/safety/property/conversations/${ids.thread}/block`;
        assert.equal((await request(block, 'stranger', 'PUT', { blocked: true })).status, 404);
        assert.equal((await request(block, 'visitor', 'PUT', { blocked: true })).status, 200);
        assert.equal((await request(ownerReply, 'admin', 'POST', { message: 'Blocked reply' })).status, 403);
        assert.equal((await request(block, 'visitor', 'PUT', { blocked: false })).status, 200);
        assert.equal((await request(ownerReply, 'admin', 'POST', { message: 'Unblocked' })).status, 200);
    } finally {
        await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
});
