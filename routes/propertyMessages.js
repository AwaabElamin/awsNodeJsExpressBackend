const router = require('express').Router();
const messages = require('../controllers/propertyMessages');
const requireUser = require('../middleware/requireAutoUser');
const requireContentPolicy = require('../middleware/requireContentPolicy');
const limitStarts = require('../middleware/limitAutoConversationStarts');
const limitMessages = require('../middleware/limitAutoMessages');

const requireAdmin = (req, res, next) => req.account.role === 'Admin'
    ? next() : res.status(403).json({ status: 'fail', message: 'Admin access required.' });

router.post('/conversations', requireUser, requireContentPolicy, limitStarts, messages.start);
router.get('/conversations', requireUser, messages.list(false));
router.get('/conversations/:id', requireUser, messages.get(false));
router.post('/conversations/:id/messages', requireUser, requireContentPolicy, limitMessages, messages.reply(false));
router.get('/messages/inbox', requireUser, requireAdmin, messages.list(true));
router.get('/messages/inbox/:id', requireUser, requireAdmin, messages.get(true));
router.post('/messages/inbox/:id/reply', requireUser, requireAdmin, requireContentPolicy, limitMessages, messages.reply(true));

module.exports = router;
