const policy = require('../lib/contentPolicy');

module.exports = (req, res, next) => {
    if (!req.account || req.account.contentPolicyVersion !== policy.version) {
        return res.status(428).json({
            status: 'fail',
            code: 'CONTENT_POLICY_REQUIRED',
            message: 'Please review and accept the content policy before continuing.',
            data: policy
        });
    }
    return next();
};
