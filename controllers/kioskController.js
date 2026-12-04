const db = require('../db');
const mqttService = require('../services/mqttService');
const logger = require('../utils/logger');
const { ensureBookingChargingSession } = require('../services/bookingSessionService');

/**
 * POST /api/kiosk/:kioskId/connected
 *
 * Called by the User Website Charge page on mount when a ?kiosk= param is present.
 * No auth required — the kiosk itself has no logged-in user.
 */
exports.kioskConnected = async (req, res) => {
  const { kioskId } = req.params;

  try {
    const kiosk = await db.kiosks.findOne(kioskId);
    if (!kiosk) {
      return res.status(404).json({ error: `Kiosk '${kioskId}' not found` });
    }

    mqttService.publishCommand(kioskId, 'update_screen', {
      message: 'User Connected - Completing Charge on Phone'
    });

    logger.mqtt(`[DEBUG-KIOSK] Kiosk ${kioskId}: user connected ping sent (endpoint /api/kiosk/:kioskId/connected fired)`);

    return res.status(200).json({
      success: true,
      message: `Screen update sent to kiosk ${kioskId}`
    });
  } catch (err) {
    logger.error(`Kiosk connected endpoint error for ${kioskId}: ${err.message}`);
    return res.status(500).json({ error: 'Internal server error', details: err.message });
  }
};

/**
 * GET /api/kiosk/:kioskId/lock-status
 *
 * Polled by the ESP32 every 15 seconds.
 * Returns whether a 'confirmed' booking currently owns this kiosk within [valid_from, valid_until].
 * Lazily marks passed 'confirmed' bookings as 'no_show' and expires their access codes.
 */
exports.getLockStatus = async (req, res) => {
  const { kioskId } = req.params;

  try {
    const kiosk = await db.kiosks.findOne(kioskId);
    if (!kiosk) {
      return res.status(404).json({ error: `Kiosk '${kioskId}' not found` });
    }

    const now = new Date().toISOString();

    // Lazy cleanup for expired bookings so released/no-show slots never linger
    const expiredConfirmed = await db.bookings.findExpiredConfirmedForKiosk(kioskId, now);
    if (expiredConfirmed.length > 0) {
      const expiredIds = expiredConfirmed.map(b => b.id);
      await db.bookings.bulkUpdateStatus(expiredIds, 'no_show');
      await db.slotAccessCodes.expireByBookingIds(expiredIds);
      logger.info(`[KioskLock] Auto-marked ${expiredIds.length} no-show booking(s) for ${kioskId}: ${expiredIds.join(', ')}`);
    }

    const expiredActive = await db.bookings.findExpiredActiveForKiosk(kioskId, now);
    if (expiredActive.length > 0) {
      const completedIds = expiredActive.map(b => b.id);
      await db.bookings.bulkUpdateStatus(completedIds, 'completed');
      logger.info(`[KioskLock] Closed ${completedIds.length} past-window active booking(s) as completed for ${kioskId}: ${completedIds.join(', ')}`);
    }

    // Keep kiosk locked throughout [arrival_time, slot_end_time] for active
    // states ('confirmed', 'active_unlocked', 'charging')
    const activeBooking = await db.bookings.findActiveBookingForKiosk(kioskId, now);
    if (activeBooking) {
      return res.status(200).json({
        locked: true,
        bookingId: activeBooking.id,
        endsAt: new Date(activeBooking.slot_end_time).toISOString()
      });
    }

    return res.status(200).json({ locked: false });
  } catch (err) {
    logger.error(`Kiosk lock-status error for ${kioskId}: ${err.message}`);
    return res.status(500).json({ error: 'Internal server error', details: err.message });
  }
};

/**
 * POST /api/kiosk/verify-access-code
 *
 * Called by the ESP32 when a user submits a 4-digit access code on the keypad.
 * Returns HTTP 200 with { valid: false, reason } for failed verification attempts.
 */
exports.verifyAccessCode = async (req, res) => {
  try {
    const { kioskId, accessCode } = req.body || {};

    if (!kioskId || typeof kioskId !== 'string' || !kioskId.trim()) {
      return res.status(400).json({ error: 'kioskId is required' });
    }

    const normalizedKioskId = kioskId.trim();
    const kiosk = await db.kiosks.findOne(normalizedKioskId);
    if (!kiosk) {
      return res.status(404).json({ error: `Kiosk '${normalizedKioskId}' not found` });
    }

    if (!accessCode || !String(accessCode).trim()) {
      return res.status(200).json({ valid: false, reason: 'Invalid code' });
    }

    const normalizedCode = String(accessCode).trim();

    // 1. Does a slot_access_codes row exist matching this kioskId + accessCode?
    const matches = await db.slotAccessCodes.findAllByKioskAndCode(normalizedKioskId, normalizedCode);
    if (matches.length === 0) {
      return res.status(200).json({ valid: false, reason: 'Invalid code' });
    }

    // Prefer an unused code if an older historical row shared the same 4 digits
    const codeRecord = matches.find(m => m.status === 'unused') || matches[0];

    // 2. Is its status 'unused'?
    if (codeRecord.status === 'used') {
      return res.status(200).json({ valid: false, reason: 'Code already used' });
    }
    if (codeRecord.status === 'expired') {
      const reason = codeRecord.slot_bookings?.status === 'cancelled'
        ? 'Booking cancelled'
        : 'Booking expired';
      return res.status(200).json({ valid: false, reason });
    }
    if (codeRecord.status !== 'unused') {
      return res.status(200).json({ valid: false, reason: 'Invalid code' });
    }

    // 3. Is the current server time within [valid_from, valid_until]?
    const now = new Date();
    const validFrom = new Date(codeRecord.valid_from);
    const validUntil = new Date(codeRecord.valid_until);

    if (now < validFrom) {
      return res.status(200).json({ valid: false, reason: 'Booking not active yet' });
    }
    if (now > validUntil) {
      await db.slotAccessCodes.updateStatus(codeRecord.id, 'expired');
      if (codeRecord.slot_bookings?.status === 'confirmed') {
        await db.bookings.updateStatus(codeRecord.slot_bookings.id, 'no_show');
      }
      return res.status(200).json({ valid: false, reason: 'Booking expired' });
    }

    // 4. Is the associated booking status 'confirmed'?
    const booking = codeRecord.slot_bookings;
    if (!booking) {
      return res.status(200).json({ valid: false, reason: 'Invalid code' });
    }
    if (booking.status === 'cancelled') {
      return res.status(200).json({ valid: false, reason: 'Booking cancelled' });
    }
    if (booking.status === 'active_unlocked' || booking.status === 'charging') {
      return res.status(200).json({ valid: false, reason: 'Code already used' });
    }
    if (booking.status === 'no_show' || booking.status === 'completed') {
      return res.status(200).json({ valid: false, reason: 'Booking expired' });
    }
    if (booking.status !== 'confirmed') {
      return res.status(200).json({ valid: false, reason: 'Booking not active yet' });
    }

    // All 4 checks passed — atomically mark code used, unlock booking, ensure single charging session
    const claimedCode = await db.slotAccessCodes.markUsedIfUnused(codeRecord.id);
    if (!claimedCode) {
      return res.status(200).json({ valid: false, reason: 'Code already used' });
    }

    await db.bookings.updateStatus(booking.id, 'active_unlocked');

    const { sessionId, energyRate } = await ensureBookingChargingSession(booking);
    const targetEnergyKwh = booking.target_energy_kwh != null
      ? parseFloat(booking.target_energy_kwh)
      : 0;

    logger.info(`[KioskVerify] Kiosk ${normalizedKioskId}: code verified for booking ${booking.id} → active_unlocked (sessionId=${sessionId})`);

    return res.status(200).json({
      valid: true,
      sessionId,
      targetEnergyKwh,
      energyRate
    });
  } catch (err) {
    logger.error(`Verify access code error: ${err.message}`);
    return res.status(500).json({ error: 'Internal server error', details: err.message });
  }
};
