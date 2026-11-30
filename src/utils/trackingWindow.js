const { getDistanceMatrix, getApiKey } = require('../services/mapsService');

const IST_OFFSET_MS = 330 * 60 * 1000; // Asia/Kolkata UTC+05:30
const ONE_HOUR_MS = 60 * 60 * 1000;
const MATRIX_THROTTLE_MS = 60 * 1000;

// In-memory throttle cache for Google Distance Matrix per bookingId
const _matrixCache = new Map();

/**
 * Parse start hour & minute from booking.timeSlot string.
 * Supports labels like:
 *  - "Morning (8:00 AM - 12:00 PM)"
 *  - "6:00 AM - 8:00 AM"
 *  - "Afternoon (1:00 PM - 5:00 PM)"
 *  - "morning" / "afternoon" / "evening" / "full_day"
 */
const parseSlotStartTime = (timeSlot) => {
  const raw = String(timeSlot || 'morning').trim();
  const timeMatch = raw.match(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i);
  if (timeMatch) {
    let hour = Number(timeMatch[1]);
    const minute = Number(timeMatch[2] || 0);
    const meridiem = timeMatch[3] ? timeMatch[3].toLowerCase() : null;

    if (meridiem === 'pm' && hour < 12) hour += 12;
    if (meridiem === 'am' && hour === 12) hour = 0;

    if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
      return { hour, minute };
    }
  }

  const lower = raw.toLowerCase();
  if (lower.includes('afternoon')) return { hour: 13, minute: 0 };
  if (lower.includes('evening')) return { hour: 17, minute: 0 };
  // Default for "morning", "full_day", or unrecognised slot
  return { hour: 8, minute: 0 };
};

/**
 * Compute the scheduled start Date (UTC) interpreting scheduledDate's calendar date in IST.
 */
const getBookingScheduledStart = (booking) => {
  if (!booking) return null;
  const baseDate = booking.scheduledDate ? new Date(booking.scheduledDate) : new Date(booking.createdAt || Date.now());
  if (Number.isNaN(baseDate.getTime())) return null;

  const { hour, minute } = parseSlotStartTime(booking.timeSlot);

  // Shift to IST to read calendar year/month/day accurately regardless of host TZ
  const istDate = new Date(baseDate.getTime() + IST_OFFSET_MS);
  const year = istDate.getUTCFullYear();
  const month = istDate.getUTCMonth();
  const day = istDate.getUTCDate();

  const utcMillisForIstWallClock = Date.UTC(year, month, day, hour, minute, 0, 0) - IST_OFFSET_MS;
  return new Date(utcMillisForIstWallClock);
};

/**
 * Timestamp when live GPS tracking activates (1 hour before scheduled start).
 */
const getTrackingStartsAt = (booking) => {
  const scheduledStart = getBookingScheduledStart(booking);
  if (!scheduledStart) return null;
  return new Date(scheduledStart.getTime() - ONE_HOUR_MS);
};

/**
 * True when live GPS streaming should be active:
 * - status === 'in_progress', OR
 * - status === 'assigned' and now >= (scheduledStart - 60 minutes)
 */
const isTrackingWindowOpen = (booking, now = new Date()) => {
  if (!booking) return false;
  if (booking.status === 'in_progress') return true;
  if (booking.status !== 'assigned') return false;

  const trackingStartsAt = getTrackingStartsAt(booking);
  if (!trackingStartsAt) return false;
  return now.getTime() >= trackingStartsAt.getTime();
};

/**
 * Pure Haversine distance + conservative heavy machinery ETA fallback.
 */
const computeHaversineEstimate = (lat1, lng1, lat2, lng2) => {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  const roadKm = Number((R * c * 1.25).toFixed(2));
  // Heavy tractor/harvester road speed ~24 km/h => ~2.5 min/km
  const etaMinutes = Math.max(1, Math.round(roadKm * 2.5));
  return { distanceKm: roadKm, etaMinutes, source: 'haversine' };
};

/**
 * Compute road distance & ETA using throttled Google Distance Matrix API with Haversine fallback.
 */
const computeLiveDistanceAndEta = async (bookingId, lat, lng, destCoordinates) => {
  const destLng = Array.isArray(destCoordinates) && destCoordinates.length >= 2 ? Number(destCoordinates[0]) : null;
  const destLat = Array.isArray(destCoordinates) && destCoordinates.length >= 2 ? Number(destCoordinates[1]) : null;

  if (
    !Number.isFinite(lat) ||
    !Number.isFinite(lng) ||
    !Number.isFinite(destLat) ||
    !Number.isFinite(destLng)
  ) {
    return { distanceKm: null, etaMinutes: null, estimatedArrival: null };
  }

  const key = String(bookingId || `${lat},${lng}`);
  const nowMs = Date.now();
  const cached = _matrixCache.get(key);

  if (cached && nowMs - cached.ts < MATRIX_THROTTLE_MS) {
    return {
      distanceKm: cached.distanceKm,
      etaMinutes: cached.etaMinutes,
      estimatedArrival: new Date(nowMs + cached.etaMinutes * 60 * 1000),
    };
  }

  let result = null;
  if (getApiKey()) {
    try {
      const dm = await getDistanceMatrix(
        { lat, lng },
        { lat: destLat, lng: destLng }
      );
      if (dm && dm.success && Number.isFinite(dm.distanceKm)) {
        const etaMins = Math.max(
          1,
          Number(dm.machineryTransitDurationMinutes || dm.durationMinutes || 1)
        );
        result = {
          distanceKm: Number(dm.distanceKm.toFixed(1)),
          etaMinutes: Math.round(etaMins),
        };
      }
    } catch (err) {
      // Fall back cleanly to Haversine below
    }
  }

  if (!result) {
    const fallback = computeHaversineEstimate(lat, lng, destLat, destLng);
    result = {
      distanceKm: Number(fallback.distanceKm.toFixed(1)),
      etaMinutes: fallback.etaMinutes,
    };
  }

  _matrixCache.set(key, {
    ts: nowMs,
    distanceKm: result.distanceKm,
    etaMinutes: result.etaMinutes,
  });

  return {
    distanceKm: result.distanceKm,
    etaMinutes: result.etaMinutes,
    estimatedArrival: new Date(nowMs + result.etaMinutes * 60 * 1000),
  };
};

module.exports = {
  parseSlotStartTime,
  getBookingScheduledStart,
  getTrackingStartsAt,
  isTrackingWindowOpen,
  computeHaversineEstimate,
  computeLiveDistanceAndEta,
};
