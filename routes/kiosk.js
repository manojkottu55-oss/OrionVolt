const express = require('express');
const router = express.Router();
const kioskController = require('../controllers/kioskController');

// Hardware / kiosk endpoints (no user auth middleware; validated by kioskId)
router.post('/verify-access-code', kioskController.verifyAccessCode);
router.get('/:kioskId/lock-status', kioskController.getLockStatus);
router.post('/:kioskId/connected', kioskController.kioskConnected);

module.exports = router;
