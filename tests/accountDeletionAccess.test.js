const assert = require('node:assert/strict');
const { test } = require('node:test');
process.env.JWT_SECRET = 'account-deletion-test-only-secret';
const account = {
    _id: '0123456789abcdef01234567', email: 'client@example.invalid',
    role: 'Client', isActive: true, password: 'test-hash'
};
let currentAccount = account;
let revoked = false;
let passwordValid = true;
let deletionCalls = 0;
let deletionFailure = false;
function mock(name, exports) {
    const path = require.resolve(name);
    require.cache[path] = { id: path, filename: path, loaded: true, exports };
}
mock('../models/users', {
    findByEmail: async () => currentAccount,
    findByLoginId: async () => currentAccount
});
mock('../models/accountDeletion', {
    hasDeletedEmail: async () => revoked,
    listPendingReviews: async () => [{ _id: 'review-id', userId: account._id }],
    deletePersonalAccount: async () => {
        deletionCalls++;
        if (deletionFailure) throw new Error('Storage failed');
        return { deleted: true, reviewId: null };
    }
});
mock('bcrypt', { compare: async () => passwordValid, compareSync: () => passwordValid });
const JwtManager = require('../jwt/jwtManager');
const controller = require('../controllers/accountDeletion');
const auth = require('../controllers/auth');
const request = (claims = { email: account.email, accountId: account._id }) => ({
    headers: { authorization: `Bearer ${new JwtManager().generate(claims)}` },
    body: { confirmation: 'DELETE', password: 'test-password' }
});
const response = () => ({
    code: 200, status(code) { this.code = code; return this; },
    json(body) { this.body = body; return this; }
});

test('account deletion requires a valid session, explicit confirmation and the current password', async () => {
    const missing = response();
    await controller.deleteAccount({ headers: {}, body: {} }, missing);
    assert.equal(missing.code, 401);
    const unconfirmed = response();
    const req = request();
    req.body.confirmation = 'delete';
    await controller.deleteAccount(req, unconfirmed);
    assert.equal(unconfirmed.code, 400);
    passwordValid = false;
    const wrong = response();
    await controller.deleteAccount(request(), wrong);
    assert.equal(wrong.code, 403);
    assert.equal(deletionCalls, 0);
    passwordValid = true;
});

test('deleted or mismatched identities cannot delete a newly registered same-email account', async () => {
    revoked = true;
    const legacy = response();
    await controller.deleteAccount(request({ email: account.email }), legacy);
    assert.equal(legacy.code, 401);
    const mismatch = response();
    await controller.deleteAccount(request({ email: account.email, accountId: 'another-account' }), mismatch);
    assert.equal(mismatch.code, 401);
    assert.equal(deletionCalls, 0);
    revoked = false;
});

test('deletion returns success only after storage confirms completion and surfaces storage failures', async () => {
    const success = response();
    await controller.deleteAccount(request(), success);
    assert.equal(success.body.data.deleted, true);
    deletionFailure = true;
    const failed = response();
    await controller.deleteAccount(request(), failed);
    assert.equal(failed.code, 503);
    assert.equal(failed.body.status, 'error');
    deletionFailure = false;
});

test('normal authorization rejects missing accounts and revoked legacy sessions but accepts current identity claims', async () => {
    currentAccount = null;
    const missing = response();
    await auth.authorize(request(), missing, () => assert.fail('Missing account authorized'));
    assert.equal(missing.code, 401);
    currentAccount = account;
    revoked = true;
    const old = response();
    await auth.authorize(request({ email: account.email }), old, () => assert.fail('Deleted session authorized'));
    assert.equal(old.code, 401);
    let accepted = false;
    await auth.authorize(request(), response(), () => { accepted = true; });
    assert.ok(accepted);
    revoked = false;
});

test('only administrators can read pending shared-record deletion reviews', async () => {
    const denied = response();
    await controller.listReviews({ user: { email: account.email } }, denied, assert.ifError);
    assert.equal(denied.code, 403);
    currentAccount = { ...account, role: 'Admin' };
    const allowed = response();
    await controller.listReviews({ user: { email: account.email } }, allowed, assert.ifError);
    assert.equal(allowed.body.data[0]._id, 'review-id');
    const deletion = response();
    await controller.deleteAccount(request(), deletion);
    assert.equal(deletion.code, 403);
    currentAccount = account;
});
