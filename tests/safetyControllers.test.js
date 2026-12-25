const assert = require('node:assert/strict');
const { test } = require('node:test');
const mongoose = require('mongoose');

function mock(name, exports) {
    const filename = require.resolve(name);
    require.cache[filename] = { id: filename, filename, loaded: true, exports };
}
const ids = {
    owner: new mongoose.Types.ObjectId(), visitor: new mongoose.Types.ObjectId(),
    stranger: new mongoose.Types.ObjectId(), item: new mongoose.Types.ObjectId()
};
const account = id => ({ _id: id, email: `${id}@example.invalid`, firstname: 'Test', lastname: 'Person' });
const thread = { _id: ids.item, ownerId: ids.owner, visitorId: ids.visitor, messages: [], vehicleLabel: 'Item' };
const blocked = new Set();
let writes = 0;
let savedReport;
let sendError;
const safety = {
    send: async (first, second, write) => {
        if (sendError) throw sendError;
        if (blocked.has(String(first)) || blocked.has(String(second))) {
            const error = new Error('Blocked');
            error.code = 'SAFETY_BLOCKED';
            throw error;
        }
        return write({ transaction: true });
    },
    setBlock: async (actor, other, value) => value ? blocked.add(String(actor)) : blocked.delete(String(actor)),
    isBlockedBy: async actor => blocked.has(String(actor)),
    createReport: async data => { savedReport = data; return { _id: ids.item }; }
};
const messageStore = {
    getByIdAdmin: async () => thread,
    createConversation: async (data, session) => { assert.ok(session.transaction); writes++; return { _id: ids.item, ...data }; },
    create: async (data, session) => { assert.ok(session.transaction); writes++; return { _id: ids.item, ...data }; },
    appendOwnerMessage: async (id, owner, body, session) => { assert.ok(session.transaction); writes++; return thread; },
    appendForAccount: async (id, user, body, session) => { assert.ok(session.transaction); writes++; return thread; },
    appendMessage: async (id, user, sender, body, session) => { assert.ok(session.transaction); writes++; return thread; }
};
mock('../models/safety', safety);
mock('../models/users', {
    findPlatformOwnerById: async () => ({ _id: ids.owner }),
    findByEmail: async () => null
});
mock('../models/autoUsedCar', { getContactTarget: async () => ({ _id: ids.item, ownerId: ids.owner, make: 'Vehicle' }) });
mock('../models/groceryProduct', { getContactTarget: async () => ({ _id: ids.item, ownerId: ids.owner, title: 'Product' }) });
mock('../models/autoMessage', messageStore);
mock('../models/groceryMessage', messageStore);
mock('../models/propertyConversation', messageStore);
let propertyHidden;
const propertySafety = {
    getContactTarget: async (_id, user) => ({ ownerId: String(user._id) === String(ids.owner) ? ids.owner : undefined }),
    setHiddenByIdAdmin: async (_id, hidden, session) => { assert.ok(session); propertyHidden = hidden; },
    getByIdAdmin: async () => ({ _id: ids.item }),
    photoUrls: async () => []
};
mock('../lib/propertySafety', propertySafety);
const controller = require('../controllers/safety');
const auto = require('../controllers/autoMessages');
const grocery = require('../controllers/groceryMessages');
const response = () => ({ statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } });
const req = (platform, who) => ({ params: { platform, id: String(ids.item) }, account: account(who), body: {} });

test('only participants can block or report a conversation; report inputs are validated', async () => {
    for (const platform of ['auto', 'groceries']) {
        let res = response();
        await controller.setBlock({ ...req(platform, ids.stranger), body: { blocked: true } }, res, assert.ifError);
        assert.equal(res.statusCode, 404);
        res = response();
        await controller.report({ ...req(platform, ids.stranger), body: { kind: 'conversation', targetId: ids.item, reason: 'Abuse' } }, res, assert.ifError);
        assert.equal(res.statusCode, 404);
        for (const reason of ['', ' ', 'x'.repeat(1001)]) {
            res = response();
            await controller.report({ ...req(platform, ids.visitor), body: { kind: 'listing', targetId: ids.item, reason } }, res, assert.ifError);
            assert.equal(res.statusCode, 400);
        }
        res = response();
        await controller.report({ ...req(platform, ids.visitor), body: { kind: 'listing', targetId: ids.item, reason: ' Inappropriate ', reporterId: ids.stranger } }, res, assert.ifError);
        assert.equal(res.statusCode, 201);
        assert.equal(String(savedReport.reporterId), String(ids.visitor));
        assert.equal(String(savedReport.reportedUserId), String(ids.owner));
        assert.equal(savedReport.reason, 'Inappropriate');
        res = response();
        await controller.report({ ...req(platform, ids.owner), body: { kind: 'listing', targetId: ids.item, reason: 'Own listing' } }, res, assert.ifError);
        assert.equal(res.statusCode, 400);
    }
});

test('property listings and participant conversations can be reported and reviewed', async () => {
    let res = response();
    await controller.report({ ...req('property', ids.visitor), body: { kind: 'listing', targetId: ids.item, reason: 'Misleading' } }, res, assert.ifError);
    assert.equal(res.statusCode, 201);
    assert.equal(savedReport.platform, 'property');
    res = response();
    await controller.report({ ...req('property', ids.owner), body: { kind: 'listing', targetId: ids.item, reason: 'Own listing' } }, res, assert.ifError);
    assert.equal(res.statusCode, 400);
    res = response();
    await controller.report({ ...req('property', ids.stranger), body: { kind: 'conversation', targetId: ids.item, reason: 'Abuse' } }, res, assert.ifError);
    assert.equal(res.statusCode, 404);
    res = response();
    await controller.report({ ...req('property', ids.visitor), body: { kind: 'conversation', targetId: ids.item, reason: 'Abuse' } }, res, assert.ifError);
    assert.equal(res.statusCode, 201);
    assert.equal(savedReport.kind, 'conversation');
    assert.equal(String(savedReport.reportedUserId), String(ids.owner));

    const originalStart = mongoose.connection.startSession;
    const session = { withTransaction: async fn => fn(), endSession: async () => {} };
    mongoose.connection.startSession = async () => session;
    let report = { _id: ids.item, targetId: ids.item, platform: 'property', kind: 'listing', status: 'open' };
    safety.getReport = async () => report;
    safety.reviewReport = async () => ({ ...report, status: 'actioned', action: 'hide_listing' });
    safety.restoreReport = async () => ({ ...report, status: 'dismissed', action: 'restore_listing' });
    try {
        res = response();
        await controller.reviewReport({ params: { id: String(ids.item) }, body: { action: 'hide_listing' }, admin: { email: 'admin@example.invalid' } }, res, assert.ifError);
        assert.equal(res.statusCode, 200);
        assert.equal(propertyHidden, true);
        report = { ...report, status: 'actioned', action: 'hide_listing' };
        res = response();
        await controller.reviewReport({ params: { id: String(ids.item) }, body: { action: 'restore_listing' }, admin: { email: 'admin@example.invalid' } }, res, assert.ifError);
        assert.equal(res.statusCode, 200);
        assert.equal(propertyHidden, false);
        report = { ...report, status: 'open', kind: 'conversation' };
        let removed = false;
        messageStore.deleteByIdAdmin = async (id, passedSession) => {
            assert.equal(String(id), String(ids.item));
            assert.equal(passedSession, session);
            removed = true;
        };
        res = response();
        await controller.reviewReport({ params: { id: String(ids.item) }, body: { action: 'remove_conversation' }, admin: { email: 'admin@example.invalid' } }, res, assert.ifError);
        assert.equal(res.statusCode, 200);
        assert.equal(removed, true);
    } finally { mongoose.connection.startSession = originalStart; }
});

test('blocks reject both initial and follow-up messages in both marketplaces and unblock restores sending', async () => {
    for (const platform of ['auto', 'groceries']) {
        const start = platform === 'auto' ? auto.startConversation : grocery.create;
        const replyOwner = platform === 'auto' ? auto.replyAsOwner : grocery.replyAsOwner;
        const replyVisitor = platform === 'auto' ? auto.replyAsVisitor : grocery.replyAsVisitor;
        const blockReq = { ...req(platform, ids.owner), body: { blocked: true } };
        await controller.setBlock(blockReq, response(), assert.ifError);
        const initialWrites = writes;
        let res = response();
        await start({ account: account(ids.visitor), body: { vehicleId: ids.item, productId: ids.item, message: 'Hello' } }, res, assert.ifError);
        assert.equal(res.statusCode, 403);
        for (const [handler, who] of [[replyOwner, ids.owner], [replyVisitor, ids.visitor]]) {
            res = response();
            await handler({ ...req(platform, who), body: { message: 'Hello' } }, res, assert.ifError);
            assert.equal(res.statusCode, 403);
        }
        assert.equal(writes, initialWrites);
        await controller.setBlock({ ...blockReq, body: { blocked: false } }, response(), assert.ifError);
        res = response();
        await replyVisitor({ ...req(platform, ids.visitor), body: { message: 'Hello' } }, res, assert.ifError);
        assert.equal(res.statusCode, 200);
        assert.equal(writes, initialWrites + 1);
    }
});

test('message storage failures cannot be returned as successful sends', async () => {
    sendError = new Error('transaction unavailable');
    try {
        for (const [platform, start, reply] of [
            ['auto', auto.startConversation, auto.replyAsOwner],
            ['groceries', grocery.create, grocery.replyAsOwner]
        ]) {
            let res = response();
            await start({ account: account(ids.visitor), body: { vehicleId: ids.item, productId: ids.item, message: 'Hello' } }, res, assert.ifError);
            assert.equal(res.statusCode, 503, `${platform} initial send must fail`);
            res = response();
            await reply({ ...req(platform, ids.owner), body: { message: 'Hello' } }, res, assert.ifError);
            assert.equal(res.statusCode, 503, `${platform} reply must fail`);
        }
    } finally { sendError = null; }
});

test('admin reviews perform the matching moderation action in the same transaction', async () => {
    const originalStart = mongoose.connection.startSession;
    const fakeSession = { withTransaction: async fn => fn(), endSession: async () => {} };
    mongoose.connection.startSession = async () => fakeSession;
    let hidden = 0;
    let removed = 0;
    const cars = require('../models/autoUsedCar');
    cars.hideByIdAdmin = async (id, session) => { assert.equal(session, fakeSession); hidden++; };
    messageStore.deleteByIdAdmin = async (id, session) => { assert.equal(session, fakeSession); removed++; };
    safety.getReport = async () => ({ _id: ids.item, platform: 'auto', kind: 'listing', status: 'open', targetId: ids.item });
    safety.reviewReport = async (id, status, action, reviewer, session) => {
        assert.equal(session, fakeSession);
        assert.equal(status, 'actioned');
        assert.equal(reviewer, 'admin@example.invalid');
        return { _id: id };
    };
    try {
        let res = response();
        await controller.reviewReport({ params: { id: String(ids.item) }, body: { action: 'remove_conversation' }, admin: { email: 'admin@example.invalid' } }, res, assert.ifError);
        assert.equal(res.statusCode, 400);
        assert.equal(removed, 0);
        res = response();
        await controller.reviewReport({ params: { id: String(ids.item) }, body: { action: 'hide_listing' }, admin: { email: 'admin@example.invalid' } }, res, assert.ifError);
        assert.equal(res.statusCode, 200);
        assert.equal(hidden, 1);
    } finally { mongoose.connection.startSession = originalStart; }
});

test('admin review routes use the existing authentication and admin gates', () => {
    mock('../controllers/adminUsers', new Proxy({}, { get: () => (req, res) => res.end() }));
    const router = require('../routes/adminUsers');
    const authorize = require('../controllers/auth').authorize;
    const requireAdmin = require('../middleware/requireAdmin');
    assert.ok(router.stack.some(layer => layer.handle === authorize));
    assert.ok(router.stack.some(layer => layer.handle === requireAdmin));
    for (const [path, method] of [['/safety/reports', 'get'], ['/safety/reports/:id', 'get'], ['/safety/reports/:id', 'patch']]) {
        assert.ok(router.stack.some(layer => layer.route?.path === path && layer.route.methods[method]));
    }
});
