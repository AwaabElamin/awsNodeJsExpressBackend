const assert = require('node:assert/strict');
const { test } = require('node:test');
const mongoose = require('mongoose');
const DB = require('../lib/db');
const mediaPath = require.resolve('../lib/accountDeletionMedia');
let mediaFailure = false;
let mediaCalls = 0;
require.cache[mediaPath] = {
    id: mediaPath, filename: mediaPath, loaded: true,
    exports: { deleteAccountMedia: async () => {
        mediaCalls++;
        if (mediaFailure) throw new Error('Media unavailable');
    } }
};
const User = mongoose.model('User', new mongoose.Schema({}));
const calls = [];
let sharedBusiness = false;
let deletedCount = 1;
const client = {};
mongoose.connection.getClient = () => client;
mongoose.connection.collection = (name) => ({
    findOne: async () => sharedBusiness && name === 'clientprojects' ? { _id: 'project' } : null,
    deleteMany: async (filter) => { calls.push({ name, operation: 'deleteMany', filter }); }
});
User.findOneAndUpdate = (filter) => ({
    lean: async () => { calls.push({ name: 'User', operation: 'lock', filter }); return {}; }
});
User.deleteOne = async (filter) => {
    calls.push({ name: 'User', operation: 'deleteOne', filter });
    return { deletedCount };
};
const store = (name) => ({
    deleteMany: async (filter) => { calls.push({ name, operation: 'deleteMany', filter }); },
    updateMany: async (filter, update) => { calls.push({ name, operation: 'updateMany', filter, update }); }
});
const connections = {
    carshop: { models: { usedCars: store('cars'), autoMessages: store('carMessages') } },
    groceries: { models: { GroceryProduct: store('products'), GroceryMessage: store('groceryMessages') } },
    'property-management': { collection: () => ({ findOne: async () => null }) }
};
for (const connection of Object.values(connections)) connection.getClient = () => client;
DB.getConnection = (name) => connections[name];
let ended = false;
mongoose.startSession = async () => ({
    withTransaction: async (callback) => callback(),
    endSession: async () => { ended = true; }
});
const AccountDeletion = require('../models/accountDeletion');
mongoose.model('PropertyConversation').updateMany = store('propertyMessages').updateMany;
const Review = mongoose.model('AccountDeletion');
Review.init = async () => {};
Review.findOneAndUpdate = (filter, update) => ({
    lean: async () => { calls.push({ name: 'review', filter, update }); return { _id: 'review-id' }; }
});
const account = { _id: new mongoose.Types.ObjectId(), email: 'client@example.invalid' };

test('personal deletion removes only owned listings and authored messages, retaining shared business records for review', async () => {
    sharedBusiness = true;
    calls.length = 0;
    const result = await AccountDeletion.deletePersonalAccount(account);
    assert.deepEqual(result, { deleted: true, reviewId: 'review-id' });
    assert.ok(ended);
    assert.equal(mediaCalls, 1);
    const listing = calls.find((call) => call.name === 'cars');
    assert.deepEqual(listing.filter.$or, [
        { ownerId: account._id }, { ownerId: null, email: account.email }
    ]);
    const visitor = calls.find((call) => call.name === 'carMessages');
    assert.deepEqual(visitor.update.$pull, { messages: { sender: 'visitor' } });
    assert.equal(visitor.update.$set.visitorEmail, '');
    const owner = calls.filter((call) => call.name === 'carMessages')[1];
    assert.deepEqual(owner.filter, { ownerId: account._id });
    assert.deepEqual(owner.update.$pull, { messages: { sender: 'owner' } });
    const propertyVisitor = calls.find((call) => call.name === 'propertyMessages');
    assert.deepEqual(propertyVisitor.update.$pull, { messages: { sender: 'visitor' } });
    assert.equal(propertyVisitor.update.$set.visitorId, null);
    assert.equal(propertyVisitor.update.$set.visitorEmail, '');
    assert.equal(calls.some((call) => call.name === 'clientprojects' && call.operation === 'deleteMany'), false);
    assert.deepEqual(calls.find((call) => call.name === 'experiences').filter.user.$in,
        [account.email, String(account._id), account._id]);
    assert.deepEqual(calls.find((call) => call.name === 'summaries').filter, { user: account._id });
    assert.equal(calls.at(-1).name, 'User');
    assert.equal(calls.at(-1).filter.deletionPending, true);
});

test('media failures stop deletion without reporting success or deleting the primary account', async () => {
    mediaFailure = true;
    calls.length = 0;
    await assert.rejects(AccountDeletion.deletePersonalAccount(account), /Media unavailable/);
    assert.equal(calls.some((call) => call.operation === 'deleteOne'), false);
    mediaFailure = false;
});

test('an unconfirmed primary deletion fails explicitly and closes the session', async () => {
    deletedCount = 0;
    ended = false;
    await assert.rejects(AccountDeletion.deletePersonalAccount(account), /not confirmed/);
    assert.ok(ended);
    deletedCount = 1;
});
