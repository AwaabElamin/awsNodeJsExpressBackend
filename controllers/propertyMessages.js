const mongoose = require('mongoose');
const users = require('../models/users');
const messages = require('../models/propertyConversation');
const safety = require('../models/safety');
const propertySafety = require('../lib/propertySafety');
const { findParticipantThread } = require('../lib/safetyConversation');

const validId = mongoose.isValidObjectId;
const messageText = (value) => typeof value === 'string' && value.trim().length <= 2000 ? value.trim() : '';
const notFound = (res) => res.status(404).json({ status: 'fail', message: 'Conversation not found.' });
const visitorView = (conversation) => ({
    _id: conversation._id, vehicleLabel: conversation.vehicleLabel,
    visitorName: conversation.visitorName, visitorEmail: conversation.visitorEmail,
    messages: conversation.messages, visitorUnreadCount: conversation.visitorUnreadCount,
    lastMessageAt: conversation.lastMessageAt
});

function sendFailure(res, error) {
    if (error.code === 'SAFETY_BLOCKED') return res.status(403).json({ status: 'fail', message: error.message });
    if (error.code === 'ACCOUNT_UNAVAILABLE') return res.status(409).json({ status: 'fail', message: error.message });
    console.error('Property messaging failed:', error);
    return res.status(503).json({ status: 'fail', message: 'Messaging is temporarily unavailable. Please try again.' });
}

exports.start = async (req, res) => {
    const propertyId = req.body?.propertyId;
    const body = messageText(req.body?.message);
    const visitorName = [req.account.firstname, req.account.lastname].filter(Boolean).join(' ').trim().slice(0, 100);
    const visitorEmail = String(req.account.email || '').trim().toLowerCase();
    if (!validId(propertyId) || !body || visitorName.length < 2 || visitorEmail.length > 254 ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(visitorEmail)) {
        return res.status(400).json({ status: 'fail', message: 'Provide a valid name, email, and message.' });
    }
    try {
        const property = await propertySafety.getMessageTarget(propertyId);
        if (!property) return res.status(404).json({ status: 'fail', message: 'Property listing not found.' });
        const admin = await users.findPropertyMessagingAdmin();
        if (!admin) return res.status(503).json({ status: 'fail', message: 'Property messaging is temporarily unavailable.' });
        const conversation = await safety.send(req.account._id, admin._id, async (session) => {
            await users.lockPropertyMessagingAccounts(admin._id, req.account._id, session);
            return messages.createConversation({
                propertyId: property._id, vehicleLabel: property.name.slice(0, 200),
                ownerId: admin._id, visitorId: req.account._id, visitorName, visitorEmail,
                messages: [{ sender: 'visitor', body }], lastMessageAt: new Date()
            }, session);
        });
        return res.status(201).json({ status: 'success', data: { id: conversation._id } });
    } catch (error) { return sendFailure(res, error); }
};

exports.list = (owner) => async (req, res, next) => {
    try {
        const data = owner ? await messages.listForOwner(req.account._id) : await messages.listForVisitor(req.account);
        return res.json({ status: 'success', data: owner ? data : data.map(visitorView) });
    } catch (error) { return next(error); }
};

exports.get = (owner) => async (req, res, next) => {
    if (!validId(req.params.id)) return notFound(res);
    try {
        const data = owner ? await messages.markOwnerRead(req.params.id, req.account._id)
            : await messages.readForAccount(req.params.id, req.account);
        return data ? res.json({ status: 'success', data: owner ? data : visitorView(data) }) : notFound(res);
    } catch (error) { return next(error); }
};

exports.reply = (owner) => async (req, res) => {
    if (!validId(req.params.id)) return notFound(res);
    const body = messageText(req.body?.message);
    if (!body) return res.status(400).json({ status: 'fail', message: 'Enter a message of 1 to 2000 characters.' });
    try {
        const participant = await findParticipantThread('property', req.params.id, req.account);
        if (!participant || (owner ? !participant.isOwner : !participant.isVisitor)) return notFound(res);
        if (!participant.otherId) return res.status(409).json({ status: 'fail', message: 'The other account is unavailable.' });
        const data = await safety.send(req.account._id, participant.otherId, async (session) => {
            await users.lockPropertyMessagingAccounts(participant.thread.ownerId, participant.thread.visitorId, session);
            return owner ? messages.appendOwnerMessage(req.params.id, req.account._id, body, session)
                : messages.appendForAccount(req.params.id, req.account, body, session);
        });
        return data ? res.json({ status: 'success', data: owner ? data : visitorView(data) }) : notFound(res);
    } catch (error) { return sendFailure(res, error); }
};
