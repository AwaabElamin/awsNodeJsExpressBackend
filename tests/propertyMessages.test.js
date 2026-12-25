const assert = require('node:assert/strict');
const { test } = require('node:test');
const mongoose = require('mongoose');

function mock(name, exports) {
    const filename = require.resolve(name);
    require.cache[filename] = { id: filename, filename, loaded: true, exports };
}
const ids = Object.fromEntries(['admin', 'visitor', 'stranger', 'property', 'thread']
    .map(name => [name, new mongoose.Types.ObjectId()]));
const account = (id, role = 'Client') => ({
    _id: id, role, email: `${id}@example.invalid`, firstname: 'Test', lastname: 'Person'
});
const thread = {
    _id: ids.thread, propertyId: ids.property, ownerId: ids.admin, visitorId: ids.visitor,
    vehicleLabel: 'Home', visitorName: 'Test Person', visitorEmail: 'visitor@example.invalid', messages: []
};
let admin = { _id: ids.admin };
let property = { _id: ids.property, name: 'Home' };
let blocked = false;
let unavailable = false;
let writes = [];
const session = { transaction: true };
const users = {
    findPropertyMessagingAdmin: async () => admin,
    lockPropertyMessagingAccounts: async (ownerId, visitorId, actualSession) => {
        assert.equal(String(ownerId), String(ids.admin));
        assert.equal(String(visitorId), String(ids.visitor));
        assert.equal(actualSession, session);
        if (unavailable) {
            const error = new Error('One participant is no longer available.');
            error.code = 'ACCOUNT_UNAVAILABLE';
            throw error;
        }
    }
};
const store = {
    getByIdAdmin: async () => thread,
    createConversation: async (data, actualSession) => {
        assert.equal(actualSession, session);
        writes.push(data);
        return { _id: ids.thread, ...data };
    },
    appendOwnerMessage: async (id, owner, body, actualSession) => {
        assert.equal(actualSession, session);
        writes.push({ id, owner, body });
        return thread;
    },
    appendForAccount: async (id, visitor, body, actualSession) => {
        assert.equal(actualSession, session);
        writes.push({ id, visitor, body });
        return thread;
    },
    readForAccount: async (id, visitor) => String(visitor._id) === String(ids.visitor) ? thread : null,
    markOwnerRead: async (id, owner) => String(owner) === String(ids.admin) ? thread : null,
    listForVisitor: async () => [thread],
    listForOwner: async () => [thread]
};
mock('../models/users', users);
mock('../models/propertyConversation', store);
mock('../lib/propertySafety', { getMessageTarget: async () => property });
mock('../models/safety', {
    send: async (first, second, write) => {
        assert.notEqual(String(first), String(second));
        if (blocked) {
            const error = new Error('Blocked');
            error.code = 'SAFETY_BLOCKED';
            throw error;
        }
        return write(session);
    }
});
const controller = require('../controllers/propertyMessages');
const response = () => ({
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
});
const request = (who, role = 'Client') => ({
    account: account(who, role), params: { id: String(ids.thread) },
    body: { propertyId: String(ids.property), message: ' Hello ' }
});

test('new property messages go to the configured admin and require an available public listing', async () => {
    writes = [];
    let res = response();
    await controller.start(request(ids.visitor), res);
    assert.equal(res.statusCode, 201);
    assert.equal(String(writes[0].ownerId), String(ids.admin));
    assert.equal(String(writes[0].visitorId), String(ids.visitor));
    assert.equal(writes[0].messages[0].body, 'Hello');
    property = null;
    res = response();
    await controller.start(request(ids.visitor), res);
    assert.equal(res.statusCode, 404);
    property = { _id: ids.property, name: 'Home' };
    admin = null;
    res = response();
    await controller.start(request(ids.visitor), res);
    assert.equal(res.statusCode, 503);
    admin = { _id: ids.admin };
    res = response();
    await controller.start({ ...request(ids.visitor), body: { propertyId: ids.property, message: 'x'.repeat(2001) } }, res);
    assert.equal(res.statusCode, 400);
    assert.equal(writes.length, 1);
});

test('only the visitor or assigned current admin can access and reply; visitor views omit internal ids', async () => {
    writes = [];
    let res = response();
    await controller.get(false)(request(ids.stranger), res, assert.ifError);
    assert.equal(res.statusCode, 404);
    res = response();
    await controller.get(false)(request(ids.visitor), res, assert.ifError);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.data.ownerId, undefined);
    assert.equal(res.body.data.propertyId, undefined);
    res = response();
    await controller.reply(false)(request(ids.stranger), res);
    assert.equal(res.statusCode, 404);
    res = response();
    await controller.reply(true)(request(ids.admin), res);
    assert.equal(res.statusCode, 404);
    res = response();
    await controller.reply(true)(request(ids.admin, 'Admin'), res);
    assert.equal(res.statusCode, 200);
    assert.equal(writes.length, 1);
    res = response();
    await controller.reply(false)(request(ids.visitor), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.data.ownerId, undefined);
    assert.equal(writes.length, 2);
});

test('blocks and unavailable accounts prevent both new and follow-up writes', async () => {
    writes = [];
    blocked = true;
    for (const [handler, req] of [
        [controller.start, request(ids.visitor)],
        [controller.reply(false), request(ids.visitor)],
        [controller.reply(true), request(ids.admin, 'Admin')]
    ]) {
        const res = response();
        await handler(req, res);
        assert.equal(res.statusCode, 403);
    }
    blocked = false;
    unavailable = true;
    const res = response();
    await controller.reply(true)(request(ids.admin, 'Admin'), res);
    assert.equal(res.statusCode, 409);
    assert.equal(writes.length, 0);
    unavailable = false;
});

test('a deleted visitor cannot regain a property thread by matching an empty email', async () => {
    const findParticipantThread = require('../lib/safetyConversation').findParticipantThread;
    const visitorId = thread.visitorId;
    const visitorEmail = thread.visitorEmail;
    thread.visitorId = null;
    thread.visitorEmail = '';
    try {
        assert.equal(await findParticipantThread('property', String(ids.thread), { ...account(ids.stranger), email: '' }), null);
        const adminParticipant = await findParticipantThread('property', String(ids.thread), account(ids.admin, 'Admin'));
        assert.equal(adminParticipant.otherId, null);
    } finally {
        thread.visitorId = visitorId;
        thread.visitorEmail = visitorEmail;
    }
});

test('property write routes require authentication, explicit policy acceptance and rate limits', () => {
    const router = require('../routes/propertyMessages');
    const requireUser = require('../middleware/requireAutoUser');
    const requirePolicy = require('../middleware/requireContentPolicy');
    const limitStarts = require('../middleware/limitAutoConversationStarts');
    const limitMessages = require('../middleware/limitAutoMessages');
    for (const path of ['/conversations', '/conversations/:id/messages', '/messages/inbox/:id/reply']) {
        const layer = router.stack.find(item => item.route?.path === path && item.route.methods.post);
        const handlers = layer.route.stack.map(item => item.handle);
        assert.ok(handlers.includes(requireUser));
        assert.ok(handlers.includes(requirePolicy));
        assert.ok(handlers.includes(path === '/conversations' ? limitStarts : limitMessages));
    }
    const adminRoute = router.stack.find(item => item.route?.path === '/messages/inbox' && item.route.methods.get);
    const adminGuard = adminRoute.route.stack[1].handle;
    const denied = response();
    adminGuard(request(ids.visitor), denied, () => assert.fail('Visitor passed admin guard'));
    assert.equal(denied.statusCode, 403);
    let passed = false;
    adminGuard(request(ids.admin, 'Admin'), response(), () => { passed = true; });
    assert.equal(passed, true);
});
