const assert = require('node:assert/strict');
const { test } = require('node:test');

test('property conversations, moderation and deletion use real MongoDB transactions', {
    skip: process.env.PROPERTY_MESSAGING_DB_TEST !== '1'
}, async () => {
    const uri = process.env.PROPERTY_MESSAGING_TEST_URI || '';
    assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:\d+\/copilot_property_test\?replicaSet=rs0&directConnection=true$/,
        'Use only the dedicated local disposable replica set');
    const mongoose = require('mongoose');
    const DB = require('../lib/db');
    const mediaPath = require.resolve('../lib/accountDeletionMedia');
    require.cache[mediaPath] = {
        id: mediaPath, filename: mediaPath, loaded: true,
        exports: { deleteAccountMedia: async () => {} }
    };
    const photoPath = require.resolve('../lib/autoHubS3');
    require.cache[photoPath] = {
        id: photoPath, filename: photoPath, loaded: true,
        exports: { getPhotoUrl: async () => '' }
    };
    const response = () => ({
        statusCode: 200,
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; }
    });
    try {
        await DB.connect(uri);
        for (const [name, dbName] of [
            ['carshop', 'copilot_property_carshop'],
            ['groceries', 'copilot_property_groceries'],
            ['property-management', 'copilot_property_management']
        ]) await DB.createConnection(name, uri, { dbName });
        require('../models/users');
        require('../models/autoUsedCar');
        require('../models/autoMessage');
        require('../models/groceryProduct');
        require('../models/groceryMessage');
        const Property = require('../propertyManagement/models/Property');
        const User = mongoose.model('User');
        const conversations = require('../models/propertyConversation');
        const safety = require('../models/safety');
        const AccountDeletion = require('../models/accountDeletion');
        const messages = require('../controllers/propertyMessages');
        const moderation = require('../controllers/safety');
        await Promise.all([
            User.init(), Property.init(), mongoose.model('PropertyConversation').init(),
            mongoose.model('SafetyPair').init(), mongoose.model('SafetyReport').init(),
            mongoose.model('AccountDeletion').init(),
            DB.getConnection('carshop').model('usedCars').init(),
            DB.getConnection('carshop').model('autoMessages').init(),
            DB.getConnection('groceries').model('GroceryProduct').init(),
            DB.getConnection('groceries').model('GroceryMessage').init()
        ]);
        const [admin, visitor] = await User.create([
            { username: 'admin', email: 'admin@example.invalid', role: 'Admin', emailVerified: true },
            { email: 'visitor@example.invalid', role: 'Visitors', firstname: 'Test', lastname: 'Visitor', emailVerified: true }
        ]);
        const property = await Property.create({ name: 'Test home', address: 'Test', type: 'House', price: 1, status: 'Vacant' });
        const adminAccount = { _id: admin._id, email: admin.email, role: 'Admin' };
        const visitorAccount = {
            _id: visitor._id, email: visitor.email, role: 'Visitors', firstname: 'Test', lastname: 'Visitor'
        };
        const start = () => ({
            account: visitorAccount, body: { propertyId: String(property._id), message: 'Visitor message' }
        });
        let res = response();
        await messages.start(start(), res);
        assert.equal(res.statusCode, 201);
        const id = String(res.body.data.id);
        const reply = (account, body) => ({ account, params: { id }, body: { message: body } });
        res = response();
        await messages.reply(true)(reply(adminAccount, 'Admin reply'), res);
        assert.equal(res.statusCode, 200);
        await safety.setBlock(visitor._id, admin._id, true);
        res = response();
        await messages.reply(true)(reply(adminAccount, 'Blocked reply'), res);
        assert.equal(res.statusCode, 403);
        await safety.setBlock(visitor._id, admin._id, false);

        res = response();
        await messages.start(start(), res);
        assert.equal(res.statusCode, 201);
        const reportedId = String(res.body.data.id);
        res = response();
        await moderation.report({
            account: visitorAccount, params: { platform: 'property' },
            body: { kind: 'conversation', targetId: reportedId, reason: 'Test report' }
        }, res, assert.ifError);
        assert.equal(res.statusCode, 201);
        const reportId = String(res.body.data.id);
        res = response();
        await moderation.reviewReport({
            params: { id: reportId }, body: { action: 'remove_conversation' },
            admin: { email: admin.email }
        }, res, assert.ifError);
        assert.equal(res.statusCode, 200);
        assert.equal(await conversations.getByIdAdmin(reportedId), null);

        const deletion = await AccountDeletion.deletePersonalAccount(visitorAccount);
        assert.equal(deletion.deleted, true);
        const remaining = await conversations.getByIdAdmin(id);
        assert.equal(remaining.visitorId, null);
        assert.equal(remaining.visitorEmail, '');
        assert.deepEqual(remaining.messages.map(message => message.body), ['Admin reply']);
        res = response();
        await messages.reply(true)(reply(adminAccount, 'After deletion'), res);
        assert.equal(res.statusCode, 409);
        res = response();
        await messages.start(start(), res);
        assert.equal(res.statusCode, 409);
    } finally {
        await DB.disconnectAll();
    }
});
