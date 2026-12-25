const mongoose = require('mongoose');

const messageSchema = new mongoose.Schema({
    sender: { type: String, enum: ['visitor', 'owner'], required: true },
    body: { type: String, required: true, maxlength: 2000 },
    createdAt: { type: Date, default: Date.now }
});

const conversationSchema = new mongoose.Schema({
    propertyId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
    vehicleLabel: { type: String, required: true, maxlength: 200 },
    ownerId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
    visitorId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
    visitorName: { type: String, required: true, maxlength: 100 },
    visitorEmail: { type: String, required: true, maxlength: 254 },
    messages: { type: [messageSchema], default: [] },
    ownerUnreadCount: { type: Number, default: 1 },
    visitorUnreadCount: { type: Number, default: 0 },
    lastMessageAt: { type: Date, default: Date.now }
}, { timestamps: true });

conversationSchema.index({ ownerId: 1, lastMessageAt: -1 });
conversationSchema.index({ visitorId: 1, lastMessageAt: -1 });
const Conversation = mongoose.models.PropertyConversation || mongoose.model('PropertyConversation', conversationSchema);

class PropertyConversations {
    static async createConversation(data, session) {
        const [created] = await Conversation.create([data], { session });
        return created;
    }

    static async listForVisitor(account) {
        return Conversation.find({ visitorId: account._id }).sort({ lastMessageAt: -1 }).lean();
    }

    static async listForOwner(ownerId) {
        return Conversation.find({ ownerId }).sort({ lastMessageAt: -1 }).lean();
    }

    static async readForAccount(id, account) {
        return Conversation.findOneAndUpdate({ _id: id, visitorId: account._id },
            { $set: { visitorUnreadCount: 0 } }, { new: true }).lean();
    }

    static async markOwnerRead(id, ownerId) {
        return Conversation.findOneAndUpdate({ _id: id, ownerId },
            { $set: { ownerUnreadCount: 0 } }, { new: true }).lean();
    }

    static async appendForAccount(id, account, body, session) {
        return Conversation.findOneAndUpdate({ _id: id, visitorId: account._id }, {
            $push: { messages: { sender: 'visitor', body } },
            $inc: { ownerUnreadCount: 1 }, $set: { lastMessageAt: new Date() }
        }, { new: true, runValidators: true, session }).lean();
    }

    static async appendOwnerMessage(id, ownerId, body, session) {
        return Conversation.findOneAndUpdate({ _id: id, ownerId }, {
            $push: { messages: { sender: 'owner', body } },
            $inc: { visitorUnreadCount: 1 }, $set: { lastMessageAt: new Date() }
        }, { new: true, runValidators: true, session }).lean();
    }

    static async getByIdAdmin(id) { return Conversation.findById(id).lean(); }
    static async deleteByIdAdmin(id, session) { return Conversation.findByIdAndDelete(id, { session }).lean(); }
}

module.exports = PropertyConversations;
