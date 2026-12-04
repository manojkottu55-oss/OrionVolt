const db = require('../db');
const { supabase } = require('../config/supabaseClient');
const { getTariffConfig } = require('../db/tariffConfig');

/**
 * Create or retrieve the signin_sessions and charging_sessions records
 * corresponding to an unlocked slot booking so charging can start immediately.
 */
async function ensureBookingChargingSession(booking) {
  const sessionId = `BOOKING-${booking.id.replace(/-/g, '').substring(0, 16)}`;

  let vehicleType = null;
  if (booking.vehicle_id) {
    try {
      const vehicle = await db.vehicleMaster.findById(booking.vehicle_id);
      if (vehicle?.type) vehicleType = vehicle.type;
    } catch (_) {
      // Non-fatal fallback to null
    }
  }

  const existingSignin = await db.signinSessions.findBySessionId(sessionId);
  if (!existingSignin) {
    const { error: sessionErr } = await supabase
      .from('signin_sessions')
      .upsert({
        session_id:             sessionId,
        user_id:                booking.user_id,
        kiosk_id:               booking.kiosk_id,
        vehicle_type:           vehicleType,
        vehicle_id:             booking.vehicle_id || null,
        target_type:            'energy',
        target_value:           booking.target_energy_kwh,
        requested_energy:       booking.target_energy_kwh,
        estimated_time_minutes: booking.estimated_time_minutes || 0,
        estimated_amount:       booking.estimated_amount || 0,
        status:                 'charging'
      }, { onConflict: 'session_id' });

    if (sessionErr) throw sessionErr;
  }

  const tariff = await getTariffConfig();
  const energyRate = parseFloat(tariff.energy_rate_per_kwh || 12);

  let chargingSession = await db.chargingSessions.findBySessionId(sessionId);
  if (!chargingSession) {
    chargingSession = await db.chargingSessions.create({
      sessionId,
      sessionType:    'signin',
      kioskId:        booking.kiosk_id,
      startTime:      new Date().toISOString(),
      energyRateUsed: energyRate,
      status:         'active'
    });
  }

  return {
    sessionId,
    chargingSession,
    energyRate: parseFloat(chargingSession.energy_rate_used || energyRate)
  };
}

module.exports = { ensureBookingChargingSession };
