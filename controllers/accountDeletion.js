const bcrypt = require('bcrypt');
const JwtManager = require('../jwt/jwtManager');
const users = require('../models/users');
const AccountDeletion = require('../models/accountDeletion');

exports.listReviews = async (req, res, next) => {
    try {
        const account = await users.findByEmail(req.user.email);
        if (!account || account.role !== 'Admin') {
            return res.status(403).json({ status: 'fail', message: 'Administrator access is required.' });
        }
        return res.json({ status: 'success', data: await AccountDeletion.listPendingReviews() });
    } catch (error) {
        return next(error);
    }
};

exports.deleteAccount = async (req, res) => {
    const header = req.headers.authorization;
    const match = typeof header === 'string' && /^Bearer (\S+)$/.exec(header);
    const identity = match && new JwtManager().verify(match[1]);
    if (!identity || identity.autoHub === true || typeof identity.email !== 'string') {
        return res.status(401).json({ status: 'fail', message: 'Sign in to delete your account.' });
    }
    const { password, confirmation } = req.body || {};
    if (confirmation !== 'DELETE' || typeof password !== 'string' || !password || password.length > 1024) {
        return res.status(400).json({ status: 'fail', message: 'Provide your current password and type DELETE to confirm.' });
    }
    try {
        const account = await users.findByEmail(identity.email.trim().toLowerCase());
        if (!account || (identity.accountId && identity.accountId !== String(account._id)) ||
            (!identity.accountId && await AccountDeletion.hasDeletedEmail(account.email))) {
            return res.status(401).json({ status: 'fail', message: 'Your session is no longer valid. Sign in again.' });
        }
        if (!['Visitors', 'Client'].includes(account.role) ||
            (account.isActive === false && !account.deletionPending)) {
            return res.status(403).json({ status: 'fail', message: 'This account cannot be deleted here. Contact support.' });
        }
        if (!await bcrypt.compare(password, account.password)) {
            return res.status(403).json({ status: 'fail', message: 'Your current password is incorrect.' });
        }
        const result = await AccountDeletion.deletePersonalAccount(account);
        return res.json({ status: 'success', data: result });
    } catch (error) {
        console.error('Account deletion failed', { name: error.name, code: error.code });
        return res.status(503).json({
            status: 'error',
            message: 'Account deletion could not be completed. Your account may be locked while deletion is pending. Retry with the same session and password, or contact support.'
        });
    }
};
