const policy = require('../lib/contentPolicy');
const users = require('../models/users');

exports.accept = async (req, res, next) => {
    if (req.body?.accepted !== true || req.body?.version !== policy.version) {
        return res.status(400).json({ status: 'fail', message: 'Review and accept the current content policy.' });
    }
    try {
        const account = await users.acceptContentPolicy(req.account._id, policy.version);
        if (!account) return res.status(403).json({ status: 'fail', message: 'Account is not eligible to accept this policy.' });
        return res.json({ status: 'success', data: { version: account.contentPolicyVersion, acceptedAt: account.contentPolicyAcceptedAt } });
    } catch (error) {
        return next(error);
    }
};
