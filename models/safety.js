const mongoose = require('mongoose');

const pairSchema = new mongoose.Schema({
    _id: String,
    blockedBy: { type: [mongoose.Schema.Types.ObjectId], default: [] },
    revision: { type: Number, default: 0 }
}, { versionKey: false });
const reportSchema = new mongoose.Schema({
    platform: { type: String, enum: ['auto', 'groceries', 'property'], required: true },
    kind: { type: String, enum: ['listing', 'conversation'], required: true },
    targetId: { type: mongoose.Schema.Types.ObjectId, required: true },
    reporterId: { type: mongoose.Schema.Types.ObjectId, required: true },
    reportedUserId: { type: mongoose.Schema.Types.ObjectId },
    reason: { type: String, required: true, maxlength: 1000 },
    status: { type: String, enum: ['open', 'dismissed', 'actioned'], default: 'open' },
    action: { type: String, default: '' },
    reviewedBy: { type: String, default: '' },
    reviewedAt: Date
}, { timestamps: true });
reportSchema.index({ status: 1, createdAt: -1 });
const Pair = mongoose.models.SafetyPair || mongoose.model('SafetyPair', pairSchema);
const Report = mongoose.models.SafetyReport || mongoose.model('SafetyReport', reportSchema);

function pairKey(first, second) {
    return [String(first), String(second)].sort().join(':');
}

class Safety {
    static async send(first, second, write) {
        if (!first || !second || String(first) === String(second)) {
            const error = new Error('You cannot message this account.');
            error.code = 'SAFETY_BLOCKED';
            throw error;
        }
        const session = await mongoose.connection.startSession();
        let result;
        try {
            await session.withTransaction(async () => {
                // Every send and block writes the same pair document, serializing their order.
                const pair = await Pair.findOneAndUpdate(
                    { _id: pairKey(first, second) },
                    { $inc: { revision: 1 }, $setOnInsert: { blockedBy: [] } },
                    { upsert: true, new: true, session }
                ).lean();
                if (pair.blockedBy.length) {
                    const error = new Error('Messaging is unavailable because one participant blocked the other.');
                    error.code = 'SAFETY_BLOCKED';
                    throw error;
                }
                result = await write(session);
            });
            return result;
        } finally { await session.endSession(); }
    }

    static async setBlock(actor, other, blocked) {
        const key = pairKey(actor, other);
        const update = blocked ? { $addToSet: { blockedBy: actor } } : { $pull: { blockedBy: actor } };
        // The atomic pair update conflicts with a concurrently running send transaction.
        await Pair.updateOne({ _id: key }, update, { upsert: blocked });
        return blocked;
    }

    static async isBlockedBy(actor, other) {
        const pair = await Pair.findById(pairKey(actor, other)).lean();
        return !!pair && pair.blockedBy.some(id => String(id) === String(actor));
    }

    static async createReport(data) { return Report.create(data); }
    static async listReports() {
        const [open, hidden] = await Promise.all([
            Report.find({ status: 'open' }).sort({ createdAt: 1 }).limit(200).lean(),
            Report.find({ platform: 'property', status: 'actioned', action: 'hide_listing' })
                .sort({ reviewedAt: -1 }).limit(200).lean()
        ]);
        return [...open, ...hidden];
    }
    static async getReport(id) { return Report.findById(id).lean(); }
    static async reviewReport(id, status, action, reviewer, session) {
        return Report.findOneAndUpdate({ _id: id, status: 'open' }, {
            $set: { status, action, reviewedBy: reviewer, reviewedAt: new Date() }
        }, { new: true, session }).lean();
    }
    static async restoreReport(id, reviewer, session) {
        const update = {
            $set: { status: 'dismissed', action: 'restore_listing', reviewedBy: reviewer, reviewedAt: new Date() }
        };
        const restored = await Report.findOneAndUpdate(
            { _id: id, platform: 'property', status: 'actioned', action: 'hide_listing' },
            update, { new: true, session }
        ).lean();
        if (restored) await Report.updateMany(
            { targetId: restored.targetId, platform: 'property', status: 'actioned', action: 'hide_listing' },
            update, { session }
        );
        return restored;
    }
}

module.exports = Safety;
