import { haversineDistance } from './optimizer.js';

const WALK_SPEED_MPS = 1.33; // ~4.8 km/h
const URBAN_DETOUR_FACTOR = 1.28;

let mapsLoadPromise = null;
let loadedApiKey = null;

/**
 * Dynamically load the Google Maps JavaScript API with Places & Geometry libraries.
 */
export function loadGoogleMapsApi(apiKey) {
  if (!apiKey) {
    return Promise.reject(new Error('Missing Google Maps API key.'));
  }

  if (window.google?.maps?.Map && loadedApiKey === apiKey) {
    return Promise.resolve(window.google.maps);
  }

  if (mapsLoadPromise && loadedApiKey === apiKey) {
    return mapsLoadPromise;
  }

  loadedApiKey = apiKey;
  mapsLoadPromise = new Promise((resolve, reject) => {
    // Clean up any previous failed script tag
    const existing = document.getElementById('gmaps-sdk-script');
    if (existing) existing.remove();

    const callbackName = '__pintpathGmapsInit';
    let settled = false;

    window.gm_authFailure = () => {
      if (!settled) {
        settled = true;
        mapsLoadPromise = null;
        reject(
          new Error(
            'Google Maps rejected the API key. Check that the key is valid, billing is enabled, and Maps JavaScript API is active.'
          )
        );
      } else {
        window.dispatchEvent(new CustomEvent('pintpath:gmaps-auth-error'));
      }
    };

    window[callbackName] = () => {
      delete window[callbackName];
      if (!settled) {
        settled = true;
        resolve(window.google.maps);
      }
    };

    const script = document.createElement('script');
    script.id = 'gmaps-sdk-script';
    script.async = true;
    script.defer = true;
    script.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(
      apiKey
    )}&libraries=places,geometry&v=weekly&callback=${callbackName}`;

    script.onerror = () => {
      delete window[callbackName];
      if (!settled) {
        settled = true;
        mapsLoadPromise = null;
        reject(new Error('Failed to load Google Maps script. Check your network connection.'));
      }
    };

    document.head.appendChild(script);
  });

  return mapsLoadPromise;
}

/**
 * Normalize opening hours from Places API (New) or Legacy Place Details.
 */
function extractNewOpeningHours(oh) {
  if (!oh) return { openingPeriods: [], weekdayDescriptions: [] };
  const periods = Array.isArray(oh.periods)
    ? oh.periods.map((p) => ({
        open: p.open
          ? { day: p.open.day, hour: p.open.hour ?? 0, minute: p.open.minute ?? 0 }
          : null,
        close: p.close
          ? { day: p.close.day, hour: p.close.hour ?? 0, minute: p.close.minute ?? 0 }
          : null,
      }))
    : [];
  const weekdayDescriptions = Array.isArray(oh.weekdayDescriptions)
    ? oh.weekdayDescriptions
    : [];
  return { openingPeriods: periods, weekdayDescriptions };
}

function extractLegacyOpeningHours(oh) {
  if (!oh) return { openingPeriods: [], weekdayDescriptions: [] };
  const periods = Array.isArray(oh.periods)
    ? oh.periods.map((p) => ({
        open: p.open
          ? {
              day: p.open.day,
              hour: p.open.hours ?? Math.floor(Number(p.open.time || 0) / 100),
              minute: p.open.minutes ?? Number(p.open.time || 0) % 100,
            }
          : null,
        close: p.close
          ? {
              day: p.close.day,
              hour: p.close.hours ?? Math.floor(Number(p.close.time || 0) / 100),
              minute: p.close.minutes ?? Number(p.close.time || 0) % 100,
            }
          : null,
      }))
    : [];
  const weekdayDescriptions = Array.isArray(oh.weekday_text)
    ? oh.weekday_text
    : [];
  return { openingPeriods: periods, weekdayDescriptions };
}

/**
 * Normalize a bar/pub from either Places API (New) or legacy PlacesService.
 */
function normalizeNewPlace(place) {
  const loc = place.location;
  if (!loc) return null;
  const lat = typeof loc.lat === 'function' ? loc.lat() : loc.lat;
  const lng = typeof loc.lng === 'function' ? loc.lng() : loc.lng;
  if (typeof lat !== 'number' || typeof lng !== 'number') return null;

  const { openingPeriods, weekdayDescriptions } = extractNewOpeningHours(
    place.regularOpeningHours
  );

  return {
    id: `gplace-${place.id}`,
    placeId: place.id,
    name: place.displayName || 'Unnamed Bar',
    lat,
    lng,
    address: shortenAddress(place.formattedAddress || ''),
    fullAddress: place.formattedAddress || '',
    rating: typeof place.rating === 'number' ? place.rating : null,
    ratingCount: typeof place.userRatingCount === 'number' ? place.userRatingCount : null,
    businessStatus: place.businessStatus || 'OPERATIONAL',
    types: Array.isArray(place.types) ? place.types : ['bar'],
    openingPeriods,
    weekdayDescriptions,
    googleMapsUri: place.googleMapsURI || '',
  };
}

function normalizeLegacyPlace(place) {
  const loc = place.geometry?.location;
  if (!loc) return null;
  const lat = typeof loc.lat === 'function' ? loc.lat() : loc.lat;
  const lng = typeof loc.lng === 'function' ? loc.lng() : loc.lng;
  if (typeof lat !== 'number' || typeof lng !== 'number') return null;

  const { openingPeriods, weekdayDescriptions } = extractLegacyOpeningHours(
    place.opening_hours
  );

  return {
    id: `gplace-${place.place_id}`,
    placeId: place.place_id,
    name: place.name || 'Unnamed Bar',
    lat,
    lng,
    address: shortenAddress(place.vicinity || place.formatted_address || ''),
    fullAddress: place.formatted_address || place.vicinity || '',
    rating: typeof place.rating === 'number' ? place.rating : null,
    ratingCount: typeof place.user_ratings_total === 'number' ? place.user_ratings_total : null,
    openNow:
      typeof place.opening_hours?.isOpen === 'function'
        ? place.opening_hours.isOpen()
        : typeof place.opening_hours?.open_now === 'boolean'
        ? place.opening_hours.open_now
        : null,
    businessStatus: place.business_status || 'OPERATIONAL',
    types: Array.isArray(place.types) ? place.types : ['bar'],
    openingPeriods,
    weekdayDescriptions,
    googleMapsUri: place.url || '',
  };
}

function shortenAddress(addr) {
  if (!addr) return '';
  const parts = addr.split(',').map((s) => s.trim()).filter(Boolean);
  return parts.slice(0, 2).join(', ');
}

const BAR_PLACE_TYPES_EXTENDED = [
  'bar',
  'pub',
  'cocktail_bar',
  'wine_bar',
  'brewery',
  'night_club',
];

const BAR_PLACE_TYPES_CORE = ['bar', 'pub', 'wine_bar', 'night_club'];

const NEW_PLACE_FIELDS = [
  'id',
  'displayName',
  'location',
  'formattedAddress',
  'rating',
  'userRatingCount',
  'businessStatus',
  'types',
  'regularOpeningHours',
  'googleMapsURI',
];

/**
 * Fetch bars & pubs near a map center and radius using Google Places.
 * Uses `includedTypes` (matching both primary and secondary bar/pub types) and
 * `DISTANCE` ranking so panning to streets like Lisburn Road always loads the
 * bars right where you're looking instead of only the top 20 city-wide venues.
 */
export async function fetchNearbyBars(
  map,
  center,
  radiusMeters,
  { rankBy = 'DISTANCE' } = {}
) {
  const clampedRadius = Math.max(200, Math.min(2500, Math.round(radiusMeters)));
  let newApiError = null;

  // 1. Try modern Places API (New): google.maps.places.Place.searchNearby
  try {
    const placesLib = google.maps.importLibrary
      ? await google.maps.importLibrary('places')
      : google.maps.places;

    if (placesLib?.Place?.searchNearby) {
      const rankPref =
        rankBy === 'POPULARITY'
          ? placesLib.SearchNearbyRankPreference?.POPULARITY || 'POPULARITY'
          : placesLib.SearchNearbyRankPreference?.DISTANCE || 'DISTANCE';

      let places = null;
      try {
        const res = await placesLib.Place.searchNearby({
          fields: NEW_PLACE_FIELDS,
          locationRestriction: {
            center: { lat: center.lat, lng: center.lng },
            radius: clampedRadius,
          },
          includedTypes: BAR_PLACE_TYPES_EXTENDED,
          maxResultCount: 20,
          rankPreference: rankPref,
        });
        places = res.places;
      } catch {
        // Fallback to core Table A types if an environment rejects newer subtypes
        const res = await placesLib.Place.searchNearby({
          fields: NEW_PLACE_FIELDS,
          locationRestriction: {
            center: { lat: center.lat, lng: center.lng },
            radius: clampedRadius,
          },
          includedTypes: BAR_PLACE_TYPES_CORE,
          maxResultCount: 20,
          rankPreference: rankPref,
        });
        places = res.places;
      }

      const bars = (places || [])
        .map(normalizeNewPlace)
        .filter((b) => b && b.businessStatus !== 'CLOSED_PERMANENTLY');

      return { bars, apiUsed: 'places-new' };
    }
  } catch (err) {
    newApiError = err;
  }

  // 2. Automatic fallback to classic PlacesService.nearbySearch (ranked by distance)
  try {
    const bars = await nearbySearchLegacy(map, center, clampedRadius);
    return { bars, apiUsed: 'places-legacy' };
  } catch (legacyErr) {
    const msg =
      legacyErr?.message ||
      newApiError?.message ||
      'Unable to load bars from Google Places API.';
    throw new Error(msg);
  }
}

/**
 * Multi-point viewport scan to uncover hidden/secondary bars across a wide visible map area
 * (overcomes Google Places' 20-results-per-request cap).
 */
export async function scanBarsInBounds(map, bounds) {
  const center = bounds.getCenter();
  const ne = bounds.getNorthEast();
  const sw = bounds.getSouthWest();

  const halfHeight = (ne.lat() - sw.lat()) / 2;
  const halfWidth = (ne.lng() - sw.lng()) / 2;
  const viewportRadius = haversineDistance(
    { lat: center.lat(), lng: center.lng() },
    { lat: ne.lat(), lng: ne.lng() }
  );

  // Query center + 2 offset points along the longer axis of the viewport
  const points = [{ lat: center.lat(), lng: center.lng() }];
  if (viewportRadius > 380) {
    if (halfWidth >= halfHeight) {
      points.push(
        { lat: center.lat(), lng: center.lng() - halfWidth * 0.5 },
        { lat: center.lat(), lng: center.lng() + halfWidth * 0.5 }
      );
    } else {
      points.push(
        { lat: center.lat() - halfHeight * 0.5, lng: center.lng() },
        { lat: center.lat() + halfHeight * 0.5, lng: center.lng() }
      );
    }
  }

  const subRadius = Math.max(250, Math.min(1400, viewportRadius * 0.65));
  const settled = await Promise.allSettled(
    points.map((pt) => fetchNearbyBars(map, pt, subRadius, { rankBy: 'DISTANCE' }))
  );

  let combined = [];
  let succeeded = 0;
  let lastError = null;
  for (const r of settled) {
    if (r.status === 'fulfilled') {
      succeeded++;
      combined = mergeBarLists(combined, r.value.bars);
    } else {
      lastError = r.reason;
    }
  }

  if (succeeded === 0 && lastError) {
    throw lastError;
  }
  return combined;
}

function nearbySearchLegacy(map, center, radiusMeters) {
  return new Promise((resolve, reject) => {
    if (!google.maps.places?.PlacesService) {
      reject(new Error('Google Places library is not available.'));
      return;
    }

    const service = new google.maps.places.PlacesService(map);

    service.nearbySearch(
      {
        location: new google.maps.LatLng(center.lat, center.lng),
        rankBy: google.maps.places.RankBy.DISTANCE,
        type: 'bar',
      },
      (results, status) => {
        if (status === google.maps.places.PlacesServiceStatus.ZERO_RESULTS) {
          resolve([]);
          return;
        }
        if (status !== google.maps.places.PlacesServiceStatus.OK) {
          reject(new Error(`Google Places error: ${status}`));
          return;
        }

        const parsed = (results || [])
          .map(normalizeLegacyPlace)
          .filter(
            (b) =>
              b &&
              b.businessStatus !== 'CLOSED_PERMANENTLY' &&
              haversineDistance(center, b) <= Math.max(radiusMeters * 1.4, 2500)
          );
        resolve(parsed);
      }
    );
  });
}

/**
 * Merge newly discovered bars into existing list without duplicates.
 */
export function mergeBarLists(existingBars, incomingBars) {
  const byId = new Map();
  for (const bar of existingBars) {
    byId.set(bar.id, bar);
  }
  for (const bar of incomingBars) {
    if (byId.has(bar.id)) {
      const prev = byId.get(bar.id);
      byId.set(bar.id, {
        ...prev,
        ...bar,
        openingPeriods:
          bar.openingPeriods?.length > 0 ? bar.openingPeriods : prev.openingPeriods || [],
        weekdayDescriptions:
          bar.weekdayDescriptions?.length > 0
            ? bar.weekdayDescriptions
            : prev.weekdayDescriptions || [],
        googleMapsUri: bar.googleMapsUri || prev.googleMapsUri || '',
      });
    } else {
      byId.set(bar.id, bar);
    }
  }
  return Array.from(byId.values());
}

/**
 * Fetch detailed opening hours & Google Maps URI for a bar if not already populated.
 */
export async function fetchBarOpeningHours(map, bar) {
  if (!bar?.placeId) return null;
  if (bar.openingPeriods?.length > 0) return null;

  // 1. Try modern Place.fetchFields
  try {
    const placesLib = google.maps.importLibrary
      ? await google.maps.importLibrary('places')
      : google.maps.places;

    if (placesLib?.Place) {
      const place = new placesLib.Place({ id: bar.placeId });
      await place.fetchFields({
        fields: ['regularOpeningHours', 'googleMapsURI', 'types'],
      });
      const { openingPeriods, weekdayDescriptions } = extractNewOpeningHours(
        place.regularOpeningHours
      );
      return {
        openingPeriods,
        weekdayDescriptions,
        googleMapsUri: place.googleMapsURI || bar.googleMapsUri || '',
        types: Array.isArray(place.types) ? place.types : bar.types,
      };
    }
  } catch {
    // Fall through to legacy PlacesService.getDetails
  }

  // 2. Fallback to legacy PlacesService.getDetails
  if (!map || !google.maps.places?.PlacesService) return null;
  return new Promise((resolve) => {
    const service = new google.maps.places.PlacesService(map);
    service.getDetails(
      {
        placeId: bar.placeId,
        fields: ['opening_hours', 'url', 'types'],
      },
      (place, status) => {
        if (status !== google.maps.places.PlacesServiceStatus.OK || !place) {
          resolve(null);
          return;
        }
        const { openingPeriods, weekdayDescriptions } = extractLegacyOpeningHours(
          place.opening_hours
        );
        resolve({
          openingPeriods,
          weekdayDescriptions,
          googleMapsUri: place.url || bar.googleMapsUri || '',
          types: Array.isArray(place.types) ? place.types : bar.types,
        });
      }
    );
  });
}

/**
 * Search for specific venues (bars, pubs, food/drink halls like Halt, clubs) OR
 * streets/neighborhoods/cities using Google Places Text Search + Geocoder.
 * Intentionally does NOT restrict `includedType: 'bar'` so hybrid venues
 * (e.g. street-food markets, music halls, event bars) are always findable!
 */
export async function searchLocationsAndBars(map, query) {
  const results = { bars: [], places: [] };
  const center = map.getCenter();
  const bounds = map.getBounds();

  // 1. Geocoder biased to current viewport for streets, roads (e.g. Lisburn Road), & cities
  try {
    const geocoder = new google.maps.Geocoder();
    const geoRes = await geocoder.geocode({
      address: query,
      ...(bounds ? { bounds } : {}),
    });
    results.places = (geoRes.results || []).slice(0, 3).map((r) => ({
      shortName: r.address_components?.[0]?.long_name || r.formatted_address.split(',')[0],
      name: r.formatted_address,
      lat: r.geometry.location.lat(),
      lng: r.geometry.location.lng(),
    }));
  } catch {
    // Geocoder might return ZERO_RESULTS for venue names
  }

  // 2. Modern Places searchByText (unrestricted type so venues like Halt always appear!)
  try {
    const placesLib = google.maps.importLibrary
      ? await google.maps.importLibrary('places')
      : google.maps.places;

    if (placesLib?.Place?.searchByText) {
      const { places } = await placesLib.Place.searchByText({
        textQuery: query,
        fields: NEW_PLACE_FIELDS,
        locationBias: {
          center: { lat: center.lat(), lng: center.lng() },
          radius: 15000,
        },
        maxResultCount: 8,
      });
      results.bars = (places || [])
        .map(normalizeNewPlace)
        .filter((b) => b && b.businessStatus !== 'CLOSED_PERMANENTLY');
      return results;
    }
  } catch {
    // Fall through to legacy textSearch
  }

  // 3. Fallback to legacy PlacesService.textSearch (no forced "bar pub" suffix)
  try {
    if (google.maps.places?.PlacesService) {
      const service = new google.maps.places.PlacesService(map);
      const legacyBars = await new Promise((resolve) => {
        service.textSearch(
          {
            query,
            location: center,
            radius: 15000,
          },
          (res, status) => {
            if (status !== google.maps.places.PlacesServiceStatus.OK || !res) {
              resolve([]);
              return;
            }
            resolve(
              res
                .slice(0, 8)
                .map(normalizeLegacyPlace)
                .filter((b) => b && b.businessStatus !== 'CLOSED_PERMANENTLY')
            );
          }
        );
      });
      results.bars = legacyBars;
    }
  } catch {
    // Ignore
  }

  return results;
}

/**
 * Parse Google Routes API duration strings (e.g. "742s") into seconds.
 */
function parseProtoDurationSeconds(durationStr) {
  if (typeof durationStr === 'number') return durationStr;
  if (typeof durationStr !== 'string') return 0;
  const parsed = parseFloat(durationStr.replace(/s$/i, ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Fetch pairwise walking distance matrix using modern Google Routes API
 * (`computeRouteMatrix`) with fallback to legacy `DistanceMatrixService`.
 */
export async function fetchGoogleWalkingMatrix(stops, apiKey = loadedApiKey) {
  if (stops.length < 3 || stops.length > 10) return null;

  // 1. Try modern Google Routes API: computeRouteMatrix
  if (apiKey) {
    try {
      const waypoints = stops.map((s) => ({
        waypoint: {
          location: {
            latLng: { latitude: s.lat, longitude: s.lng },
          },
        },
      }));

      const res = await fetch(
        'https://routes.googleapis.com/distanceMatrix/v2:computeRouteMatrix',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Goog-Api-Key': apiKey,
            'X-Goog-FieldMask':
              'originIndex,destinationIndex,distanceMeters,duration,condition',
          },
          body: JSON.stringify({
            origins: waypoints,
            destinations: waypoints,
            travelMode: 'WALK',
          }),
        }
      );

      if (res.ok) {
        const items = await res.json();
        if (Array.isArray(items) && items.length > 0) {
          const n = stops.length;
          const matrix = Array.from({ length: n }, () => new Array(n).fill(null));
          for (const item of items) {
            const r = item.originIndex;
            const c = item.destinationIndex;
            if (typeof r !== 'number' || typeof c !== 'number') continue;
            if (r === c) {
              matrix[r][c] = 0;
            } else if (typeof item.distanceMeters === 'number') {
              matrix[r][c] = item.distanceMeters;
            }
          }
          const isComplete = matrix.every((row) => row.every((v) => v !== null));
          if (isComplete) return matrix;
        }
      }
    } catch {
      // Fall through to legacy DistanceMatrixService
    }
  }

  // 2. Fallback to legacy DistanceMatrixService
  if (!google.maps.DistanceMatrixService) return null;

  const service = new google.maps.DistanceMatrixService();
  const points = stops.map((s) => new google.maps.LatLng(s.lat, s.lng));

  try {
    const response = await service.getDistanceMatrix({
      origins: points,
      destinations: points,
      travelMode: google.maps.TravelMode.WALKING,
      unitSystem: google.maps.UnitSystem.METRIC,
    });

    if (!response?.rows || response.rows.length !== stops.length) return null;

    const matrix = response.rows.map((row) =>
      row.elements.map((el) =>
        el.status === 'OK' && typeof el.distance?.value === 'number'
          ? el.distance.value
          : null
      )
    );

    const isComplete = matrix.every((row) => row.every((v) => v !== null));
    return isComplete ? matrix : null;
  } catch {
    return null;
  }
}

/**
 * Compute straight-line fallback walking route if Directions API is not yet enabled on the key.
 */
function buildFallbackRoute(orderedStops, roundTrip) {
  const sequence =
    roundTrip && orderedStops.length > 1
      ? [...orderedStops, orderedStops[0]]
      : orderedStops;

  const path = sequence.map((s) => ({ lat: s.lat, lng: s.lng }));
  const legs = [];
  let totalDistance = 0;
  let totalDuration = 0;

  for (let i = 0; i < sequence.length - 1; i++) {
    const direct = haversineDistance(sequence[i], sequence[i + 1]);
    const estDistance = direct * URBAN_DETOUR_FACTOR;
    const estDuration = estDistance / WALK_SPEED_MPS;
    legs.push({
      distance: estDistance,
      duration: estDuration,
      path: [
        { lat: sequence[i].lat, lng: sequence[i].lng },
        { lat: sequence[i + 1].lat, lng: sequence[i + 1].lng },
      ],
    });
    totalDistance += estDistance;
    totalDuration += estDuration;
  }

  return {
    path,
    legs,
    totalDistance,
    totalDuration,
    isEstimated: true,
    errorReason: null,
  };
}

/**
 * Calculate the exact street-walking pathfinder route from Stop 1 -> 2 -> 3 ...
 * Uses the modern Google Routes API (`computeRoutes`) first, then automatically
 * falls back to legacy `DirectionsService`, and finally a direct-walk estimate.
 */
export async function fetchGoogleWalkingRoute(
  orderedStops,
  { roundTrip = false, apiKey = loadedApiKey } = {}
) {
  if (orderedStops.length < 2) {
    return {
      path: [],
      legs: [],
      totalDistance: 0,
      totalDuration: 0,
      isEstimated: false,
      errorReason: null,
    };
  }

  const sequence =
    roundTrip && orderedStops.length > 1
      ? [...orderedStops, orderedStops[0]]
      : orderedStops;

  // 1. Try modern Google Routes API (v2:computeRoutes)
  if (apiKey) {
    try {
      const toWaypoint = (s) => ({
        location: {
          latLng: { latitude: s.lat, longitude: s.lng },
        },
      });

      const body = {
        origin: toWaypoint(sequence[0]),
        destination: toWaypoint(sequence[sequence.length - 1]),
        travelMode: 'WALK',
        computeAlternativeRoutes: false,
        units: 'METRIC',
      };

      const intermediates = sequence.slice(1, -1).slice(0, 23).map(toWaypoint);
      if (intermediates.length > 0) {
        body.intermediates = intermediates;
      }

      const res = await fetch(
        'https://routes.googleapis.com/directions/v2:computeRoutes',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Goog-Api-Key': apiKey,
            'X-Goog-FieldMask':
              'routes.duration,routes.distanceMeters,routes.polyline.encodedPolyline,routes.legs.distanceMeters,routes.legs.duration,routes.legs.polyline.encodedPolyline',
          },
          body: JSON.stringify(body),
        }
      );

      if (res.ok) {
        const data = await res.json();
        const route = data.routes?.[0];
        const encoded = route?.polyline?.encodedPolyline;
        if (route && encoded && google.maps.geometry?.encoding?.decodePath) {
          const decoded = google.maps.geometry.encoding
            .decodePath(encoded)
            .map((pt) => ({ lat: pt.lat(), lng: pt.lng() }));

          const legs = (route.legs || []).map((leg, i) => {
            const legEncoded = leg.polyline?.encodedPolyline;
            const legPath = legEncoded
              ? google.maps.geometry.encoding
                  .decodePath(legEncoded)
                  .map((pt) => ({ lat: pt.lat(), lng: pt.lng() }))
              : [
                  { lat: sequence[i].lat, lng: sequence[i].lng },
                  { lat: sequence[i + 1].lat, lng: sequence[i + 1].lng },
                ];
            return {
              distance: leg.distanceMeters || 0,
              duration: parseProtoDurationSeconds(leg.duration),
              path: legPath,
            };
          });

          const totalDistance =
            route.distanceMeters ||
            legs.reduce((sum, l) => sum + l.distance, 0);
          const totalDuration =
            parseProtoDurationSeconds(route.duration) ||
            legs.reduce((sum, l) => sum + l.duration, 0);

          return {
            path: decoded,
            legs,
            totalDistance,
            totalDuration,
            isEstimated: false,
            errorReason: null,
          };
        }
      }
    } catch {
      // Fall through to legacy DirectionsService
    }
  }

  // 2. Fallback to legacy Google DirectionsService
  if (!google.maps.DirectionsService) {
    return buildFallbackRoute(orderedStops, roundTrip);
  }

  const directionsService = new google.maps.DirectionsService();
  const origin = new google.maps.LatLng(sequence[0].lat, sequence[0].lng);
  const destination = new google.maps.LatLng(
    sequence[sequence.length - 1].lat,
    sequence[sequence.length - 1].lng
  );
  const waypoints = sequence.slice(1, -1).slice(0, 23).map((s) => ({
    location: new google.maps.LatLng(s.lat, s.lng),
    stopover: true,
  }));

  try {
    const result = await directionsService.route({
      origin,
      destination,
      waypoints,
      optimizeWaypoints: false,
      travelMode: google.maps.TravelMode.WALKING,
    });

    const route = result.routes?.[0];
    if (!route) {
      throw new Error('No walking route returned.');
    }

    const detailedPath = [];
    const legs = [];
    let totalDistance = 0;
    let totalDuration = 0;

    for (const leg of route.legs || []) {
      const dist = leg.distance?.value || 0;
      const dur = leg.duration?.value || 0;
      const legPath = [];

      for (const step of leg.steps || []) {
        for (const pt of step.path || []) {
          const point = { lat: pt.lat(), lng: pt.lng() };
          legPath.push(point);
          detailedPath.push(point);
        }
      }

      legs.push({ distance: dist, duration: dur, path: legPath });
      totalDistance += dist;
      totalDuration += dur;
    }

    const path =
      detailedPath.length > 1
        ? detailedPath
        : (route.overview_path || []).map((pt) => ({
            lat: pt.lat(),
            lng: pt.lng(),
          }));

    return {
      path,
      legs,
      totalDistance,
      totalDuration,
      isEstimated: false,
      errorReason: null,
    };
  } catch (err) {
    const fallback = buildFallbackRoute(orderedStops, roundTrip);
    fallback.errorReason = err?.code || err?.message || 'Routes API unavailable';
    return fallback;
  }
}

/**
 * Build a direct Google Maps walking directions URL for the planned pub crawl.
 */
export function buildGoogleMapsExportUrl(stops, roundTrip = false) {
  if (stops.length === 0) return 'https://www.google.com/maps';
  const seq = roundTrip && stops.length > 1 ? [...stops, stops[0]] : stops;
  if (seq.length === 1) {
    return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(
      `${seq[0].name} ${seq[0].address || ''}`
    )}`;
  }

  const origin = `${seq[0].lat},${seq[0].lng}`;
  const destination = `${seq[seq.length - 1].lat},${seq[seq.length - 1].lng}`;
  const waypoints = seq
    .slice(1, -1)
    .map((s) => `${s.lat},${s.lng}`)
    .join('|');

  const params = new URLSearchParams({
    api: '1',
    origin,
    destination,
    travelmode: 'walking',
  });
  if (waypoints) params.set('waypoints', waypoints);

  return `https://www.google.com/maps/dir/?${params.toString()}`;
}
