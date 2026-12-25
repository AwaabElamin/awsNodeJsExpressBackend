const users = require('../models/users');

// The admin lookup is never returned directly to a user; authorization is checked here.
async function findParticipantThread(platform, id, account) {
    const store = platform === 'auto' ? require('../models/autoMessage')
        : platform === 'groceries' ? require('../models/groceryMessage')
        : platform === 'property' ? require('../models/propertyConversation') : null;
    if (!store) return null;
    const thread = await store.getByIdAdmin(id);
    if (!thread) return null;
    const isOwner = String(thread.ownerId) === String(account._id) &&
        (platform !== 'property' || account.role === 'Admin');
    const isVisitor = thread.visitorId
        ? String(thread.visitorId) === String(account._id)
        : platform !== 'property' && String(thread.visitorEmail || '').trim().toLowerCase() === account.email;
    if (!isOwner && !isVisitor) return null;
    let visitorId = thread.visitorId;
    if (!visitorId && isVisitor) visitorId = account._id;
    if (!visitorId && isOwner && thread.visitorEmail) {
        const visitor = await users.findByEmail(String(thread.visitorEmail).trim().toLowerCase());
        if (visitor && visitor.emailVerified !== false) visitorId = visitor._id;
    }
    const otherId = isOwner ? visitorId : thread.ownerId;
    return { thread, otherId, isOwner, isVisitor };
}

module.exports = { findParticipantThread };
