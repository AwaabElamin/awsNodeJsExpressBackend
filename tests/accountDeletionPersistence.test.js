const assert = require('node:assert/strict');
const { test } = require('node:test');

test('personal deletion uses real transactions and S3 cleanup while retaining shared records', {
    skip: process.env.ACCOUNT_DELETION_DB_TEST !== '1'
}, async () => {
    const mongoose = require('mongoose');
    const DB = require('../lib/db');
    const { S3Client, PutObjectCommand, ListObjectsV2Command, DeleteObjectCommand } = require('@aws-sdk/client-s3');
    const uri = process.env.MONGODB_URI_USERS;
    const bucket = process.env.AUTOHUB_S3_BUCKET;
    assert.ok(uri && bucket, 'Explicit MongoDB and S3 configuration is required');
    const s3 = new S3Client({ region: process.env.AWS_REGION || 'us-east-1' });
    const records = [];
    const objects = [];
    try {
        await DB.connect(uri);
        await DB.createConnection('carshop', uri, { dbName: process.env.MONGODB_DB_CARSHOP || 'CarShop' });
        await DB.createConnection('groceries', uri, { dbName: process.env.MONGODB_DB_GROCERIES || 'Groceries' });
        await DB.createConnection('property-management', uri, {
            dbName: process.env.MONGODB_DB_PROPERTY_MANAGEMENT || 'PropertyManagement'
        });
        require('../models/users');
        require('../models/autoUsedCar');
        require('../models/autoMessage');
        require('../models/groceryProduct');
        require('../models/groceryMessage');
        const AccountDeletion = require('../models/accountDeletion');
        const insert = async (collection, record) => {
            records.push([collection, record._id]);
            await collection.insertOne(record);
        };
        for (const shared of [false, true]) {
            const id = new mongoose.Types.ObjectId();
            const peer = new mongoose.Types.ObjectId();
            const account = { _id: id, email: `deletion-test-${id}@example.invalid`, role: 'Visitors', isActive: true };
            const users = mongoose.connection.collection('users');
            await insert(users, account);
            records.push([mongoose.model('AccountDeletion').collection, { userId: id }]);
            const project = { _id: new mongoose.Types.ObjectId(), ownerId: id };
            if (shared) await insert(mongoose.connection.collection('clientprojects'), project);
            const key = `autohub/${id}/deletion-verification.txt`;
            const uploaded = await s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: 'Disposable release test' }));
            objects.push({ key, versionId: uploaded.VersionId });
            const chats = [];
            for (const [name, listings, messages] of [
                ['carshop', 'usedCars', 'autoMessages'],
                ['groceries', 'GroceryProduct', 'GroceryMessage']
            ]) {
                const connection = DB.getConnection(name);
                const listing = { _id: new mongoose.Types.ObjectId(), ownerId: id, email: account.email };
                await insert(connection.model(listings).collection, listing);
                const chat = {
                    _id: new mongoose.Types.ObjectId(), ownerId: peer, visitorId: id,
                    visitorName: 'Disposable test', visitorEmail: account.email,
                    messages: [{ sender: 'visitor', body: 'Delete my message' }, { sender: 'owner', body: 'Preserve peer message' }]
                };
                await insert(connection.model(messages).collection, chat);
                chats.push([connection.model(messages).collection, chat._id, connection.model(listings).collection, listing._id]);
            }
            const propertyMessages = mongoose.model('PropertyConversation').collection;
            const propertyChat = {
                _id: new mongoose.Types.ObjectId(), propertyId: new mongoose.Types.ObjectId(),
                ownerId: peer, visitorId: id, vehicleLabel: 'Disposable property',
                visitorName: 'Disposable test', visitorEmail: account.email,
                messages: [{ sender: 'visitor', body: 'Delete my message' }, { sender: 'owner', body: 'Preserve peer message' }]
            };
            await insert(propertyMessages, propertyChat);
            const result = await AccountDeletion.deletePersonalAccount(account);
            assert.equal(result.deleted, true);
            assert.equal(Boolean(result.reviewId), shared);
            assert.equal(await users.findOne({ _id: id }), null);
            assert.equal(await AccountDeletion.hasDeletedEmail(account.email), true);
            for (const [messages, chatId, listings, listingId] of chats) {
                assert.equal(await listings.findOne({ _id: listingId }), null);
                const chat = await messages.findOne({ _id: chatId });
                assert.equal(chat.visitorEmail, '');
                assert.deepEqual(chat.messages.map(message => message.body), ['Preserve peer message']);
            }
            const redactedPropertyChat = await propertyMessages.findOne({ _id: propertyChat._id });
            assert.equal(redactedPropertyChat.visitorId, null);
            assert.equal(redactedPropertyChat.visitorEmail, '');
            assert.deepEqual(redactedPropertyChat.messages.map(message => message.body), ['Preserve peer message']);
            if (shared) assert.ok(await mongoose.connection.collection('clientprojects').findOne({ _id: project._id }));
            const remaining = await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: `autohub/${id}/` }));
            assert.equal(remaining.KeyCount, 0);
        }
    } finally {
        try {
            for (const { key, versionId } of objects) {
                await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key, VersionId: versionId }));
            }
            for (const [collection, id] of records) {
                await collection.deleteOne(id instanceof mongoose.Types.ObjectId ? { _id: id } : id);
            }
        } finally {
            await DB.disconnectAll();
        }
    }
});
