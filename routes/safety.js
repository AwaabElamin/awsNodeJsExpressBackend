const express = require('express');
const { rateLimit } = require('express-rate-limit');
const requireAutoUser = require('../middleware/requireAutoUser');
const safety = require('../controllers/safety');
const router = express.Router();
const reportLimit = rateLimit({
    windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: true, legacyHeaders: false,
    message: { status: 'fail', message: 'Too many reports. Please try again later.' }
});

router.use(requireAutoUser);
router.post('/:platform/reports', reportLimit, safety.report);
router.get('/:platform/conversations/:id/block', safety.getBlock);
router.put('/:platform/conversations/:id/block', safety.setBlock);

module.exports = router;
