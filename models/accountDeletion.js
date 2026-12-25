const crypto = require('crypto');
const mongoose = require('mongoose');
const DB = require('../lib/db');
const { deleteAccountMedia } = require('../lib/accountDeletionMedia');
require('./propertyConversation');

const reviewSchema = new mongoose.Schema({
    userId: { type: mongoose.Schema.Types.ObjectId, required: true, unique: true },
    emailDigest: { type: String, required: true, index: true },
    businessReviewRequired: { type: Boolean, required: true },
    clientBriefId: { type: mongoose.Schema.Types.ObjectId, default: null },
    legacyProjectId: { type: mongoose.Schema.Types.ObjectId, default: null },
    propertyAccountId: { type: mongoose.Schema.Types.ObjectId, default: null },
    status: { type: String, enum: ['pending-review', 'completed'], required: true }
}, { timestamps: true });
const reviewModel = mongoose.models.AccountDeletion || mongoose.model('AccountDeletion', reviewSchema);
const emailDigest = (email) => crypto.createHash('sha256').update(String(email).trim().toLowerCase()).digest('hex');

function getStore(connection, name) {
    const store = connection?.models[name];
    if (!store || connection.getClient() !== mongoose.connection.getClient()) {
        throw new Error(`Account deletion requires model ${name} on the shared MongoDB client.`);
    }
    return store;
}

async function redactMessages(store, account, session, clearVisitorId = false) {
    const visitorFilter = {
        $or: [
            { visitorId: account._id },
            { visitorId: null, visitorEmail: account.email }
        ]
    };
    await store.updateMany(visitorFilter, {
        $set: { visitorName: 'Deleted account', visitorEmail: '', ...(clearVisitorId ? { visitorId: null } : {}) },
        $pull: { messages: { sender: 'visitor' } }
    }, { session });
    await store.updateMany({ ownerId: account._id }, {
        $set: { vehicleLabel: 'Deleted listing' },
        $pull: { messages: { sender: 'owner' } }
    }, { session });
}

class AccountDeletion {
    static async listPendingReviews() {
        return reviewModel.find({ status: 'pending-review' })
            .select('_id userId clientBriefId legacyProjectId propertyAccountId createdAt').sort({ createdAt: 1 }).lean();
    }
    static async hasDeletedEmail(email) {
        return Boolean(await reviewModel.exists({ emailDigest: emailDigest(email) }));
    }

    static async deletePersonalAccount(account) {
        const User = mongoose.model('User');
        const cars = getStore(DB.getConnection('carshop'), 'usedCars');
        const carMessages = getStore(DB.getConnection('carshop'), 'autoMessages');
        const groceries = getStore(DB.getConnection('groceries'), 'GroceryProduct');
        const groceryMessages = getStore(DB.getConnection('groceries'), 'GroceryMessage');
        const propertyMessages = getStore(mongoose.connection, 'PropertyConversation');
        await reviewModel.init();
        const locked = await User.findOneAndUpdate({
            _id: account._id,
            role: { $in: ['Visitors', 'Client'] },
            $or: [{ isActive: { $ne: false } }, { deletionPending: true }]
        }, { $set: { isActive: false, deletionPending: true } }, { new: true }).lean();
        if (!locked) throw new Error('Account changed before deletion.');

        await deleteAccountMedia([account._id]);
        const session = await mongoose.startSession();
        let reviewRequired = false;
        let reviewId = null;
        try {
            await session.withTransaction(async () => {
                const businessRecords = await mongoose.connection.collection('clientprojects')
                    .findOne({ ownerId: account._id }, { session, projection: { _id: 1 } });
                const brief = await mongoose.connection.collection('clientbriefs')
                    .findOne({ clientEmail: account.email }, { session, projection: { _id: 1 } });
                const legacyProject = await mongoose.connection.collection('projects')
                    .findOne({ email: account.email }, { session, projection: { _id: 1 } });
                const propertyConnection = DB.getConnection('property-management');
                if (!propertyConnection || propertyConnection.getClient() !== mongoose.connection.getClient()) {
                    throw new Error('Property-management connection is required for account deletion review.');
                }
                const propertyAccount = await propertyConnection.collection('users')
                    .findOne({ email: account.email }, { session, projection: { _id: 1 } });
                reviewRequired = Boolean(businessRecords || brief || legacyProject || propertyAccount);
                const ownedListings = {
                    $or: [{ ownerId: account._id }, { ownerId: null, email: account.email }]
                };
                await cars.deleteMany(ownedListings, { session });
                await groceries.deleteMany(ownedListings, { session });
                await redactMessages(carMessages, account, session);
                await redactMessages(groceryMessages, account, session);
                await redactMessages(propertyMessages, account, session, true);
                await mongoose.connection.collection('educations').deleteMany({ email: account.email }, { session });
                await mongoose.connection.collection('experiences').deleteMany({
                    user: { $in: [account.email, String(account._id), account._id] }
                }, { session });
                await mongoose.connection.collection('summaries').deleteMany({ user: account._id }, { session });
                const record = await reviewModel.findOneAndUpdate({ userId: account._id }, {
                    $set: {
                        emailDigest: emailDigest(account.email),
                        businessReviewRequired: reviewRequired,
                        clientBriefId: brief?._id || null,
                        legacyProjectId: legacyProject?._id || null,
                        propertyAccountId: propertyAccount?._id || null,
                        status: reviewRequired ? 'pending-review' : 'completed'
                    }
                }, { upsert: true, new: true, session }).lean();
                reviewId = reviewRequired ? String(record._id) : null;
                const deletion = await User.deleteOne({ _id: account._id, deletionPending: true }, { session });
                if (deletion.deletedCount !== 1) throw new Error('Account deletion was not confirmed.');
            });
        } finally {
            await session.endSession();
        }
        return { deleted: true, reviewId };
    }
}

module.exports = AccountDeletion;
