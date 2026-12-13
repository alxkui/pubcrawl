/**
 * Busy times model anchored to each bar's real Google Places opening hours,
 * venue type (pub, bar, brewery, nightclub), and review popularity.
 *
 * Note: Google Places API does not expose Google Maps' proprietary live
 * "Popular Times" sensor histogram, so hourly curves are transparently labeled
 * as estimates derived from real opening hours & venue popularity, paired with
 * a one-click link to view live busyness on Google Maps.
 */

export const DAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
// Display hours for pub crawls: 12 PM (12) through 1 AM (25 -> 1)
export const DISPLAY_HOURS = [12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25];

/**
 * Deterministic small hash from a bar's ID so each venue has a consistent subtle curve.
 */
function hashString(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 4294967295; // 0..1
}

/**
 * Check if a bar is open at a given day (0=Sun..6=Sat) and hour (0..25, where 24=midnight, 25=1am)
 * using real Google Places openingHours periods when available.
 */
function isOpenAt(periods, day, extendedHour) {
  if (!Array.isArray(periods) || periods.length === 0) {
    // No periods returned by Google Places: assume typical pub hours (12pm - midnight, Fri/Sat until 1am)
    const closeHour = day === 5 || day === 6 ? 25 : 24;
    return extendedHour >= 12 && extendedHour < closeHour;
  }

  // Handle 24-hour venues (single period with open day 0 hour 0 and no close)
  if (periods.length === 1 && !periods[0].close) {
    return true;
  }

  // Convert target (day, extendedHour) into minutes-of-week [0..10080)
  const targetDay = extendedHour >= 24 ? (day + 1) % 7 : day;
  const targetHour = extendedHour % 24;
  const targetMin = targetDay * 1440 + targetHour * 60 + 30; // midpoint of the hour

  for (const period of periods) {
    if (!period.open) continue;
    const openMin =
      period.open.day * 1440 +
      (period.open.hour ?? 0) * 60 +
      (period.open.minute ?? 0);

    if (!period.close) return true;
    const closeMin =
      period.close.day * 1440 +
      (period.close.hour ?? 0) * 60 +
      (period.close.minute ?? 0);

    if (closeMin >= openMin) {
      if (targetMin >= openMin && targetMin < closeMin) return true;
    } else {
      // Wraps past Saturday night into Sunday morning
      if (targetMin >= openMin || targetMin < closeMin) return true;
    }
  }

  return false;
}

/**
 * Classify venue archetype from Google Places types to shape realistic peak hours.
 */
function getVenueProfile(bar) {
  const types = (bar.types || []).map((t) => String(t).toLowerCase());
  const nameLower = (bar.name || '').toLowerCase();

  if (types.includes('night_club') || nameLower.includes('club')) {
    return { peakHour: 23.2, spread: 2.3, baseBoost: 1.05 };
  }
  if (types.includes('brewery') || types.includes('wine_bar') || nameLower.includes('taproom')) {
    return { peakHour: 20.0, spread: 2.6, baseBoost: 0.92 };
  }
  if (types.includes('restaurant') || nameLower.includes('gastropub')) {
    return { peakHour: 19.5, spread: 2.9, baseBoost: 0.95 };
  }
  // Classic pub / bar
  return { peakHour: 21.0, spread: 2.8, baseBoost: 1.0 };
}

/**
 * Day-of-week multiplier (Fri & Sat busiest, Sun afternoon/evening lively, Mon/Tue quieter).
 */
function getDayMultiplier(day) {
  switch (day) {
    case 5: // Friday
      return 1.0;
    case 6: // Saturday
      return 1.05;
    case 4: // Thursday
      return 0.84;
    case 0: // Sunday
      return 0.78;
    case 3: // Wednesday
      return 0.72;
    case 2: // Tuesday
      return 0.65;
    case 1: // Monday
    default:
      return 0.60;
  }
}

/**
 * Popularity factor derived from Google review count & rating.
 */
function getPopularityFactor(bar) {
  const count = bar.ratingCount || 0;
  const rating = bar.rating || 4.2;

  // Log-scaled volume boost (0.72 for small locals up to 1.05 for iconic 2000+ review spots)
  const volumeScore = count > 0 ? Math.min(1, Math.log10(count + 10) / 3.4) : 0.55;
  const ratingBoost = Math.max(0.88, Math.min(1.06, (rating - 3.0) / 2.0 + 0.3));
  return (0.68 + volumeScore * 0.34) * ratingBoost;
}

/**
 * Convert a 0..100 busyness score to a level descriptor.
 */
export function classifyBusyness(score, isOpen) {
  if (!isOpen || score <= 0) {
    return { level: 'closed', label: 'Closed', shortLabel: 'Closed' };
  }
  if (score >= 80) {
    return { level: 'peak', label: 'Very busy', shortLabel: 'Peak' };
  }
  if (score >= 58) {
    return { level: 'busy', label: 'Busy', shortLabel: 'Busy' };
  }
  if (score >= 34) {
    return { level: 'moderate', label: 'Moderate', shortLabel: 'Moderate' };
  }
  return { level: 'quiet', label: 'Usually quiet', shortLabel: 'Quiet' };
}

export function formatHourLabel(extendedHour) {
  const h = extendedHour % 24;
  if (h === 0) return '12 AM';
  if (h === 12) return '12 PM';
  return h > 12 ? `${h - 12} PM` : `${h} AM`;
}

export function formatShortHour(extendedHour) {
  const h = extendedHour % 24;
  if (h === 0) return '12a';
  if (h === 12) return '12p';
  return h > 12 ? `${h - 12}p` : `${h}a`;
}

/**
 * Get today's weekday opening hours text from Google's weekdayDescriptions (Mon=0..Sun=6 in Google!).
 */
function getHoursTextForDay(weekdayDescriptions, jsDay) {
  if (!Array.isArray(weekdayDescriptions) || weekdayDescriptions.length !== 7) {
    return null;
  }
  // Google Places weekdayDescriptions start on Monday (index 0) -> Sunday (index 6)
  const googleIdx = (jsDay + 6) % 7;
  const raw = weekdayDescriptions[googleIdx];
  if (!raw) return null;
  const colonIdx = raw.indexOf(':');
  return colonIdx !== -1 ? raw.slice(colonIdx + 1).trim() : raw;
}

/**
 * Compute busy times profile for a bar on a given JS day (0=Sun..6=Sat).
 */
export function getBarBusyProfile(bar, day = new Date().getDay()) {
  const periods = bar.openingPeriods || [];
  const hasRealHours = periods.length > 0;
  const profile = getVenueProfile(bar);
  const dayMult = getDayMultiplier(day);
  const popFactor = getPopularityFactor(bar);
  const jitter = hashString(bar.id || bar.name || 'bar');

  // Slight venue-specific peak offset (-0.6h to +0.6h) and Sunday earlier shift
  const sundayShift = day === 0 ? -2.0 : 0;
  const peakHour = profile.peakHour + (jitter - 0.5) * 1.2 + sundayShift;

  const hours = DISPLAY_HOURS.map((extHour) => {
    const open = isOpenAt(periods, day, extHour);
    if (!open) {
      return {
        hour: extHour,
        score: 0,
        open: false,
        ...classifyBusyness(0, false),
      };
    }

    // Main evening bell curve + mild lunchtime/afternoon bump for pubs
    const distFromPeak = (extHour - peakHour) / profile.spread;
    const eveningCurve = Math.exp(-0.5 * distFromPeak * distFromPeak);
    const lunchDist = (extHour - 13.5) / 1.8;
    const lunchBump = 0.22 * Math.exp(-0.5 * lunchDist * lunchDist);

    const raw = (0.14 + Math.max(eveningCurve, lunchBump) * 0.86) * dayMult * popFactor * profile.baseBoost;
    const score = Math.max(10, Math.min(100, Math.round(raw * 100)));

    return {
      hour: extHour,
      score,
      open: true,
      ...classifyBusyness(score, true),
    };
  });

  // Determine peak window (contiguous hours >= 75% of this day's max score)
  const maxScore = Math.max(...hours.map((h) => h.score), 0);
  let peakWindow = 'Closed';
  if (maxScore > 0) {
    const threshold = Math.max(50, maxScore * 0.78);
    const peakHours = hours.filter((h) => h.open && h.score >= threshold);
    if (peakHours.length > 0) {
      const first = peakHours[0].hour;
      const last = peakHours[peakHours.length - 1].hour + 1;
      peakWindow = `${formatShortHour(first)}–${formatShortHour(last)}`;
    } else {
      const best = hours.reduce((a, b) => (b.score > a.score ? b : a), hours[0]);
      peakWindow = formatHourLabel(best.hour);
    }
  }

  // Current hour status (when viewing today)
  const now = new Date();
  const isToday = day === now.getDay();
  let currentExtHour = now.getHours();
  if (currentExtHour < 2) currentExtHour += 24;

  const currentSlot = hours.find((h) => h.hour === currentExtHour);
  let currentStatus;
  if (isToday && currentSlot) {
    currentStatus = classifyBusyness(currentSlot.score, currentSlot.open);
  } else if (isToday) {
    const openNow =
      typeof bar.openNow === 'boolean'
        ? bar.openNow
        : isOpenAt(periods, day, now.getHours());
    currentStatus = openNow
      ? { level: 'quiet', label: 'Usually quiet', shortLabel: 'Quiet' }
      : { level: 'closed', label: 'Closed now', shortLabel: 'Closed' };
  } else {
    // Planning for another day: show that day's peak level
    currentStatus = classifyBusyness(maxScore, maxScore > 0);
  }

  return {
    day,
    dayName: DAY_SHORT[day],
    isToday,
    currentExtHour: isToday ? currentExtHour : null,
    hours,
    maxScore,
    peakWindow,
    currentStatus,
    hasRealHours,
    hoursText: getHoursTextForDay(bar.weekdayDescriptions, day),
  };
}

/**
 * Build a direct Google Maps link to view the venue's live Popular Times panel.
 */
export function buildGooglePlaceUrl(bar) {
  if (bar.googleMapsUri) return bar.googleMapsUri;
  if (bar.placeId) {
    return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(
      bar.name
    )}&query_place_id=${encodeURIComponent(bar.placeId)}`;
  }
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(
    `${bar.name} ${bar.address || ''}`
  )}`;
}
