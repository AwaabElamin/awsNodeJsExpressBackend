const assert = require('node:assert/strict');
const { test } = require('node:test');

function mock(name, exports) {
    const filename = require.resolve(name);
    require.cache[filename] = { id: filename, filename, loaded: true, exports };
}
let account = { _id: 'current-id', email: 'person@example.invalid', emailVerified: true, isActive: true };
let deleted = false;
let lookupError = null;
mock('../models/users', { findByEmail: async () => account });
mock('../models/accountDeletion', {
    hasDeletedEmail: async email => {
        assert.equal(email, 'person@example.invalid');
        if (lookupError) throw lookupError;
        return deleted;
    }
});
mock('../controllers/auth', { DEACTIVATED_MESSAGE: 'Account deactivated.' });
process.env.JWT_SECRET = 'test-only-secret';
const JwtManager = require('../jwt/jwtManager');
const requireAutoUser = require('../middleware/requireAutoUser');
const response = () => ({ statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } });

async function check(payload) {
    const token = new JwtManager().generate({ email: 'person@example.invalid', ...payload });
    const req = { headers: { authorization: `Bearer ${token}` } };
    const res = response();
    let nextError;
    let allowed = false;
    await requireAutoUser(req, res, error => { if (error) nextError = error; else allowed = true; });
    return { req, res, allowed, nextError };
}

test('current tokens bind to the existing primary account ID', async () => {
    const valid = await check({ accountId: 'current-id' });
    assert.equal(valid.allowed, true);
    assert.equal(valid.req.account._id, 'current-id');
    for (const accountId of ['deleted-id', '', null, 123]) {
        const denied = await check({ accountId });
        assert.equal(denied.res.statusCode, 401);
        assert.equal(denied.allowed, false);
    }
    account = null;
    assert.equal((await check({ accountId: 'current-id' })).res.statusCode, 401);
    account = { _id: 'current-id', email: 'person@example.invalid', emailVerified: true, isActive: true };
});

test('legacy tokens cannot revive a deleted account email, and tombstone errors fail closed', async () => {
    deleted = false;
    assert.equal((await check({})).allowed, true);
    deleted = true;
    assert.equal((await check({})).res.statusCode, 401);
    assert.equal((await check({ accountId: 'current-id' })).allowed, true);
    lookupError = new Error('Storage unavailable');
    const unavailable = await check({});
    assert.equal(unavailable.allowed, false);
    assert.equal(unavailable.nextError, lookupError);
    lookupError = null;
    deleted = false;
});
