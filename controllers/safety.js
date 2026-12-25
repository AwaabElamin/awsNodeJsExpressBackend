const mongoose = require('mongoose');
const safety = require('../models/safety');
const users = require('../models/users');
const cars = require('../models/autoUsedCar');
const products = require('../models/groceryProduct');
const autoMessages = require('../models/autoMessage');
const groceryMessages = require('../models/groceryMessage');
const { findParticipantThread } = require('../lib/safetyConversation');
const { getPhotoUrl } = require('../lib/autoHubS3');
const propertySafety = require('../lib/propertySafety');
const propertyMessages = require('../models/propertyConversation');

const listings = { auto: cars, groceries: products, property: propertySafety };
const conversations = { auto: autoMessages, groceries: groceryMessages, property: propertyMessages };
const validId = mongoose.isValidObjectId;

async function participant(req, res) {
    if (!['auto', 'groceries', 'property'].includes(req.params.platform) || !validId(req.params.id)) {
        res.status(404).json({ status: 'fail', message: 'Conversation not found.' });
        return null;
    }
    const result = await findParticipantThread(req.params.platform, req.params.id, req.account);
    if (!result) {
        res.status(404).json({ status: 'fail', message: 'Conversation not found.' });
        return null;
    }
    if (!result.otherId || String(result.otherId) === String(req.account._id)) {
        res.status(409).json({ status: 'fail', message: 'The other account is unavailable.' });
        return null;
    }
    return result;
}

exports.getBlock = async (req, res, next) => {
    try {
        const found = await participant(req, res);
        if (!found) return;
        return res.json({ status: 'success', data: { blocked: await safety.isBlockedBy(req.account._id, found.otherId) } });
    } catch (error) { return next(error); }
};

exports.setBlock = async (req, res, next) => {
    if (typeof req.body?.blocked !== 'boolean') return res.status(400).json({ status: 'fail', message: 'Provide a block choice.' });
    try {
        const found = await participant(req, res);
        if (!found) return;
        await safety.setBlock(req.account._id, found.otherId, req.body.blocked);
        return res.json({ status: 'success', data: { blocked: req.body.blocked } });
    } catch (error) { return next(error); }
};

exports.report = async (req, res, next) => {
    const { platform } = req.params;
    const { kind, targetId, reason } = req.body || {};
    if (!['auto', 'groceries', 'property'].includes(platform) || !['listing', 'conversation'].includes(kind) ||
        !validId(targetId) ||
        typeof reason !== 'string' || !reason.trim() || reason.trim().length > 1000) {
        return res.status(400).json({ status: 'fail', message: 'Choose a valid item and enter a reason of 1 to 1000 characters.' });
    }
    try {
        let reportedUserId;
        if (kind === 'conversation') {
            const found = await findParticipantThread(platform, targetId, req.account);
            if (!found) return res.status(404).json({ status: 'fail', message: 'Conversation not found.' });
            reportedUserId = found.otherId;
        } else {
            const item = await listings[platform].getContactTarget(targetId, req.account);
            if (!item) return res.status(404).json({ status: 'fail', message: 'Listing not found.' });
            reportedUserId = item.ownerId;
            if (!reportedUserId && item.email) {
                const owner = await users.findByEmail(String(item.email).trim().toLowerCase());
                reportedUserId = owner?._id;
            }
            if (String(reportedUserId || '') === String(req.account._id) ||
                String(item.email || '').trim().toLowerCase() === req.account.email) {
                return res.status(400).json({ status: 'fail', message: 'You cannot report your own listing.' });
            }
        }
        const report = await safety.createReport({
            platform, kind, targetId, reason: reason.trim(), reporterId: req.account._id, reportedUserId
        });
        return res.status(201).json({ status: 'success', data: { id: report._id } });
    } catch (error) { return next(error); }
};

exports.listReports = async (req, res, next) => {
    try { return res.json({ status: 'success', data: await safety.listReports() }); }
    catch (error) { return next(error); }
};

exports.getReport = async (req, res, next) => {
    if (!validId(req.params.id)) return res.status(404).json({ status: 'fail', message: 'Report not found.' });
    try {
        const report = await safety.getReport(req.params.id);
        if (!report) return res.status(404).json({ status: 'fail', message: 'Report not found.' });
        const store = report.kind === 'listing' ? listings[report.platform] : conversations[report.platform];
        const target = store ? await store.getByIdAdmin(report.targetId) : null;
        let photoUrls = [];
        if (target && report.kind === 'listing' && report.platform === 'property') {
            photoUrls = await propertySafety.photoUrls(target);
        } else if (target && report.kind === 'listing') {
            const keys = report.platform === 'auto'
                ? [target.mainImage, ...(target.photos || []), ...String(target.imagesFolder || '').split(';')]
                : [target.mainPhoto, ...(target.photos || [])];
            photoUrls = (await Promise.all(keys.filter(key => typeof key === 'string' && key.trim()).slice(0, 21).map(async (key) => {
                try { return await getPhotoUrl(key.trim(), target.ownerId, report.platform === 'groceries' ? 'groceries' : 'autohub'); }
                catch (_) { return ''; }
            }))).filter(Boolean);
        }
        return res.json({ status: 'success', data: { report, target, photoUrls } });
    } catch (error) { return next(error); }
};

exports.reviewReport = async (req, res, next) => {
    const { action } = req.body || {};
    if (!validId(req.params.id) || !['dismiss', 'hide_listing', 'remove_conversation', 'restore_listing'].includes(action)) {
        return res.status(400).json({ status: 'fail', message: 'Choose a valid review action.' });
    }
    try {
        const report = await safety.getReport(req.params.id);
        if (!report || (action === 'restore_listing'
            ? !(report.platform === 'property' && report.status === 'actioned' && report.action === 'hide_listing')
            : report.status !== 'open')) return res.status(404).json({ status: 'fail', message: 'Reviewable report not found.' });
        if ((action === 'hide_listing' && report.kind !== 'listing') ||
            (action === 'remove_conversation' && report.kind !== 'conversation')) {
            return res.status(400).json({ status: 'fail', message: 'Action does not match report type.' });
        }
        const session = await mongoose.connection.startSession();
        let updated;
        try {
            await session.withTransaction(async () => {
                updated = action === 'restore_listing'
                    ? await safety.restoreReport(report._id, req.admin.email, session)
                    : await safety.reviewReport(report._id, action === 'dismiss' ? 'dismissed' : 'actioned', action, req.admin.email, session);
                if (!updated) return;
                if (action === 'hide_listing' && report.platform === 'property') await propertySafety.setHiddenByIdAdmin(report.targetId, true, session);
                else if (action === 'hide_listing') await listings[report.platform].hideByIdAdmin(report.targetId, session);
                if (action === 'restore_listing') await propertySafety.setHiddenByIdAdmin(report.targetId, false, session);
                if (action === 'remove_conversation') await conversations[report.platform].deleteByIdAdmin(report.targetId, session);
            });
        } finally { await session.endSession(); }
        if (!updated) return res.status(409).json({ status: 'fail', message: 'Report was already reviewed.' });
        return res.json({ status: 'success', data: updated });
    } catch (error) { return next(error); }
};
