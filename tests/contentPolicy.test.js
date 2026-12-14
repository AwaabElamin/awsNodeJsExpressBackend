const assert = require('node:assert/strict');
const { test } = require('node:test');
const mongoose = require('mongoose');
const deletionPath = require.resolve('../models/accountDeletion');
require.cache[deletionPath] = {
    id: deletionPath, filename: deletionPath, loaded: true,
    exports: { hasDeletedEmail: async () => false }
};
const policy = require('../lib/contentPolicy');
const users = require('../models/users');
const requirePolicy = require('../middleware/requireContentPolicy');
const controller = require('../controllers/contentPolicy');

function response() {
    return {
        statusCode: 200,
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; }
    };
}

test('existing and outdated accounts must accept the current policy', () => {
    for (const version of [undefined, '', 'old-version']) {
        const res = response();
        let nextCalled = false;
        requirePolicy({ account: { contentPolicyVersion: version } }, res, () => { nextCalled = true; });
        assert.equal(res.statusCode, 428);
        assert.equal(res.body.code, 'CONTENT_POLICY_REQUIRED');
        assert.deepEqual(res.body.data, policy);
        assert.equal(nextCalled, false);
    }
    let nextCalled = false;
    requirePolicy({ account: { contentPolicyVersion: policy.version } }, response(), () => { nextCalled = true; });
    assert.equal(nextCalled, true);
});

test('acceptance requires explicit agreement and binds writes to the authenticated account', async () => {
    const original = users.acceptContentPolicy;
    const calls = [];
    users.acceptContentPolicy = async (id, version) => {
        calls.push({ id, version });
        return { contentPolicyVersion: version, contentPolicyAcceptedAt: new Date('2026-12-13') };
    };
    try {
        for (const body of [{}, { accepted: 'true', version: policy.version }, { accepted: true, version: 'old' }]) {
            const res = response();
            await controller.accept({ account: { _id: 'actual' }, body }, res, assert.ifError);
            assert.equal(res.statusCode, 400);
        }
        assert.equal(calls.length, 0);
        const res = response();
        await controller.accept({
            account: { _id: 'actual' },
            body: { accepted: true, version: policy.version, userId: 'other' }
        }, res, assert.ifError);
        assert.deepEqual(calls, [{ id: 'actual', version: policy.version }]);
        assert.equal(res.body.data.version, policy.version);
    } finally { users.acceptContentPolicy = original; }
});

test('acceptance persists version and timestamp only for eligible accounts', async () => {
    const model = mongoose.model('User');
    const original = model.findOneAndUpdate;
    const id = new mongoose.Types.ObjectId();
    let args;
    model.findOneAndUpdate = (...values) => {
        args = values;
        return { lean: async () => ({ _id: id }) };
    };
    try {
        await users.acceptContentPolicy(id, policy.version);
        assert.deepEqual(args[0], { _id: id, isActive: { $ne: false }, emailVerified: { $ne: false } });
        assert.equal(args[1].$set.contentPolicyVersion, policy.version);
        assert.ok(args[1].$set.contentPolicyAcceptedAt instanceof Date);
    } finally { model.findOneAndUpdate = original; }
});

test('authenticated policy state is loaded from the account, not the token', async () => {
    const requireAutoUser = require('../middleware/requireAutoUser');
    const JwtManager = require('../jwt/jwtManager');
    const originalFind = users.findByEmail;
    const originalSecret = process.env.JWT_SECRET;
    process.env.JWT_SECRET = 'test-only-secret';
    users.findByEmail = async () => ({
        _id: 'actual', email: 'person@example.invalid', emailVerified: true,
        contentPolicyVersion: ''
    });
    try {
        const token = new JwtManager().generate({ email: 'person@example.invalid', contentPolicyVersion: policy.version });
        const req = { headers: { authorization: `Bearer ${token}` } };
        let nextCalled = false;
        await requireAutoUser(req, response(), () => { nextCalled = true; });
        assert.equal(nextCalled, true);
        assert.equal(req.account.contentPolicyVersion, '');
        const res = response();
        requirePolicy(req, res, () => assert.fail('Outdated account should not pass'));
        assert.equal(res.statusCode, 428);
    } finally {
        users.findByEmail = originalFind;
        if (originalSecret === undefined) delete process.env.JWT_SECRET;
        else process.env.JWT_SECRET = originalSecret;
    }
});

test('all Auto and Groceries creation, upload, edit and message routes enforce acceptance after authentication', () => {
    const fake = new Proxy({}, { get: () => (req, res) => res.end() });
    for (const name of ['auto', 'autoPhotos', 'autoUsedCars', 'autoMessages', 'groceries', 'groceryMessages']) {
        const filename = require.resolve(`../controllers/${name}`);
        require.cache[filename] = { id: filename, filename, loaded: true, exports: fake };
    }
    const auth = require('../middleware/requireAutoUser');
    for (const [platform, paths] of Object.entries({
        auto: ['/usedCars/photo-upload-url', '/usedCars', '/usedCars/edit', '/conversations', '/conversations/:id/messages', '/messages/inbox/:id/reply'],
        groceries: ['/products/photo-upload-url', '/products', '/products/edit', '/conversations', '/conversations/:id/messages', '/messages/inbox/:id/reply']
    })) {
        const router = require(`../routes/${platform}`);
        for (const path of paths) {
            const route = router.stack.find((layer) => layer.route?.path === path && layer.route.methods.post).route;
            const handlers = route.stack.map((layer) => layer.handle);
            assert.ok(handlers.indexOf(auth) >= 0, `${platform} ${path} requires authentication`);
            assert.ok(handlers.indexOf(requirePolicy) > handlers.indexOf(auth), `${platform} ${path} requires policy after authentication`);
        }
    }
});
