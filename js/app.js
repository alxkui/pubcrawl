import { GOOGLE_MAPS_API_KEY } from './config.js';
import {
  optimizeStopOrder,
  formatDistance,
  formatDuration,
  haversineDistance,
} from './optimizer.js';
import {
  loadGoogleMapsApi,
  scanBarsInBounds,
  mergeBarLists,
  fetchBarOpeningHours,
  searchLocationsAndBars,
  fetchGoogleWalkingMatrix,
  fetchGoogleWalkingRoute,
  buildGoogleMapsExportUrl,
} from './google-maps-service.js';
import {
  DAY_SHORT,
  getBarBusyProfile,
  formatHourLabel,
  buildGooglePlaceUrl,
} from './busy-times.js';

const CRAWL_STORAGE_KEY = 'pintpath_gmaps_crawl_v1';
const API_KEY_STORAGE_KEY = 'pintpath_gmaps_api_key';
const DEFAULT_CENTER = { lat: 54.5973, lng: -5.9301, zoom: 15 };
const MIN_AUTO_FETCH_ZOOM = 13;

// Distinct color per walking leg so overlapping or returning paths are never ambiguous
const LEG_COLORS = [
  '#D97706', // 1 -> 2 Warm Amber
  '#0D9488', // 2 -> 3 Teal
  '#4F46E5', // 3 -> 4 Indigo
  '#E11D48', // 4 -> 5 Rose
  '#059669', // 5 -> 6 Emerald
  '#7C3AED', // 6 -> 7 Violet
  '#0284C7', // 7 -> 8 Sky
];

const RULE_PRESETS = [
  'Left hand only',
  'No phones',
  'No swearing',
  'Guinness round',
  'No pointing',
  'Accent challenge',
  'Buy for your left',
  'Shot on arrival',
];

function getLegColor(legIndex) {
  return LEG_COLORS[legIndex % LEG_COLORS.length];
}

// Subtle clean map styling so amber bar markers & walking path stand out clearly
const CLEAN_MAP_STYLES = [
  {
    featureType: 'poi.business',
    stylers: [{ visibility: 'off' }],
  },
  {
    featureType: 'poi.government',
    stylers: [{ visibility: 'off' }],
  },
  {
    featureType: 'poi.medical',
    stylers: [{ visibility: 'off' }],
  },
  {
    featureType: 'poi.school',
    stylers: [{ visibility: 'off' }],
  },
  {
    featureType: 'poi.place_of_worship',
    stylers: [{ visibility: 'off' }],
  },
  {
    featureType: 'landscape',
    elementType: 'geometry',
    stylers: [{ color: '#f5f2eb' }],
  },
  {
    featureType: 'poi.park',
    elementType: 'geometry',
    stylers: [{ color: '#dfead8' }],
  },
  {
    featureType: 'water',
    elementType: 'geometry',
    stylers: [{ color: '#cde2f5' }],
  },
  {
    featureType: 'road.highway',
    elementType: 'geometry',
    stylers: [{ color: '#f9deb2' }],
  },
  {
    featureType: 'road.arterial',
    elementType: 'geometry',
    stylers: [{ color: '#ffffff' }],
  },
];

// ── Application State ────────────────────────────────────────────────────────
const state = {
  apiKey: '',
  mapReady: false,
  bars: [],
  barById: new Map(),
  crawl: [],
  crawlTitle: 'Belfast Pub Crawl',
  autoOptimize: true,
  roundTrip: false,
  drawerOpen: false,
  cleanMapStyle: true,
  routeInfo: {
    path: [],
    legs: [],
    totalDistance: 0,
    totalDuration: 0,
    isEstimated: false,
    errorReason: null,
  },
  isFetchingBars: false,
  fetchedCircles: [], // { lat, lng, radius }
  fetchPendingAfterCurrent: false,
  routeRequestId: 0,
  undoSnapshot: null,
  openRuleEditorBarId: null, // Which stop card currently has the "+ Rule" editor expanded
  openBusyBarId: null, // Which stop card currently has the hourly Busy Times chart expanded
  busyDay: new Date().getDay(), // 0=Sun..6=Sat for viewing busy times
};

// ── Google Maps Instances ────────────────────────────────────────────────────
let map = null;
let hoverInfoWindow = null;
let selectedInfoWindow = null;
const markerById = new Map();
let routeOverlays = []; // Polylines + labeled direction pill markers
let idleFetchTimer = null;

// ── DOM Elements ─────────────────────────────────────────────────────────────
const dom = {
  mapCanvas: document.getElementById('map'),
  drawer: document.getElementById('crawl-drawer'),
  drawerCloseBtn: document.getElementById('drawer-close-btn'),
  drawerReopenBtn: document.getElementById('drawer-reopen-btn'),
  reopenCount: document.getElementById('reopen-count'),
  crawlTitleInput: document.getElementById('crawl-title-input'),
  crawlList: document.getElementById('crawl-list'),
  drawerEmpty: document.getElementById('drawer-empty'),
  dragTip: document.getElementById('drag-tip'),
  onboardingHint: document.getElementById('onboarding-hint'),
  summaryStops: document.getElementById('summary-stops'),
  summaryDistance: document.getElementById('summary-distance'),
  summaryDuration: document.getElementById('summary-duration'),
  autoOptimizeToggle: document.getElementById('auto-optimize-toggle'),
  roundTripToggle: document.getElementById('round-trip-toggle'),
  optimizeNowBtn: document.getElementById('optimize-now-btn'),
  routeStatusBar: document.getElementById('route-status-bar'),
  routeSpinner: document.getElementById('route-spinner'),
  routeStatusText: document.getElementById('route-status-text'),
  fitRouteBtn: document.getElementById('fit-route-btn'),
  openGmapsBtn: document.getElementById('open-gmaps-btn'),
  shareBtn: document.getElementById('share-btn'),
  clearAllBtn: document.getElementById('clear-all-btn'),
  pubCountPill: document.getElementById('pub-count-pill'),
  pubCountText: document.getElementById('pub-count-text'),
  refreshAreaBtn: document.getElementById('refresh-area-btn'),
  mapStyleBtn: document.getElementById('map-style-btn'),
  mapStyleLabel: document.getElementById('map-style-label'),
  apiKeyBtn: document.getElementById('api-key-btn'),
  locateBtn: document.getElementById('locate-btn'),
  searchInput: document.getElementById('search-input'),
  searchClearBtn: document.getElementById('search-clear-btn'),
  searchResults: document.getElementById('search-results'),
  toastContainer: document.getElementById('toast-container'),
  // API Key Modal
  apiModal: document.getElementById('api-key-modal'),
  apiKeyForm: document.getElementById('api-key-form'),
  apiKeyInput: document.getElementById('api-key-input'),
  apiKeyError: document.getElementById('api-key-error'),
  apiKeySubmitBtn: document.getElementById('api-key-submit-btn'),
  apiModalCloseBtn: document.getElementById('api-modal-close-btn'),
};

// ── Initialization ───────────────────────────────────────────────────────────
function init() {
  bindUIEvents();
  restoreSavedCrawlData();

  const resolvedKey = resolveInitialApiKey();
  if (resolvedKey) {
    state.apiKey = resolvedKey;
    bootGoogleMap(resolvedKey);
  } else {
    dom.pubCountText.textContent = 'Connect Google Maps key';
    openApiKeyModal({ allowDismiss: false });
  }
}

function resolveInitialApiKey() {
  const urlParams = new URLSearchParams(window.location.search);
  const urlKey = urlParams.get('key')?.trim();
  if (urlKey) {
    saveApiKey(urlKey);
    return urlKey;
  }

  if (GOOGLE_MAPS_API_KEY && GOOGLE_MAPS_API_KEY.trim()) {
    return GOOGLE_MAPS_API_KEY.trim();
  }

  try {
    return localStorage.getItem(API_KEY_STORAGE_KEY)?.trim() || '';
  } catch {
    return '';
  }
}

function saveApiKey(key) {
  try {
    if (key) localStorage.setItem(API_KEY_STORAGE_KEY, key);
    else localStorage.removeItem(API_KEY_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

async function bootGoogleMap(apiKey) {
  dom.pubCountPill.classList.add('is-loading');
  dom.pubCountText.textContent = 'Connecting Google Maps…';
  setApiModalBusy(true);
  setApiModalError('');

  try {
    await loadGoogleMapsApi(apiKey);
    state.apiKey = apiKey;
    saveApiKey(apiKey);
    closeApiKeyModal();
    initGoogleMapInstance();
  } catch (err) {
    dom.pubCountPill.classList.remove('is-loading');
    dom.pubCountText.textContent = 'API key needed';
    setApiModalError(err.message || 'Could not load Google Maps with that key.');
    openApiKeyModal({ allowDismiss: state.mapReady });
  } finally {
    setApiModalBusy(false);
  }
}

function initGoogleMapInstance() {
  const initialCenter =
    state.crawl.length > 0
      ? { lat: state.crawl[0].lat, lng: state.crawl[0].lng }
      : { lat: DEFAULT_CENTER.lat, lng: DEFAULT_CENTER.lng };

  map = new google.maps.Map(dom.mapCanvas, {
    center: initialCenter,
    zoom: DEFAULT_CENTER.zoom,
    mapTypeControl: false,
    streetViewControl: false,
    fullscreenControl: false,
    clickableIcons: false,
    zoomControl: true,
    zoomControlOptions: {
      position: google.maps.ControlPosition.LEFT_BOTTOM,
    },
    styles: state.cleanMapStyle ? CLEAN_MAP_STYLES : [],
  });

  hoverInfoWindow = new google.maps.InfoWindow({
    disableAutoPan: true,
    pixelOffset: new google.maps.Size(0, -14),
  });

  selectedInfoWindow = new google.maps.InfoWindow({
    pixelOffset: new google.maps.Size(0, -18),
  });

  state.mapReady = true;
  dom.refreshAreaBtn.classList.remove('hidden');

  // Close popup on bare map click
  map.addListener('click', () => {
    selectedInfoWindow.close();
  });

  // Automatically load nearby bars on the go whenever the map settles!
  map.addListener('idle', () => {
    updateVisibleBarCount();
    scheduleAutoBarFetch();
  });

  window.addEventListener('pintpath:gmaps-auth-error', () => {
    setApiModalError(
      'Google Maps authentication failed. Verify your API key and enabled APIs in Google Cloud Console.'
    );
    openApiKeyModal({ allowDismiss: true });
  });

  // Render restored crawl stops if any
  renderAll();
  if (state.crawl.length > 0) {
    setDrawerOpen(true);
    if (state.crawl.length >= 2) {
      updateRouteAndRefine({ refineOrderWithGoogle: false });
    }
    fitMapToCrawl();
  }
}

// ── Automatic Dynamic Google Places Bar Discovery ────────────────────────────
function computeViewportSearchArea() {
  const center = map.getCenter();
  const bounds = map.getBounds();
  if (!center || !bounds) return null;

  const ne = bounds.getNorthEast();
  const radius = haversineDistance(
    { lat: center.lat(), lng: center.lng() },
    { lat: ne.lat(), lng: ne.lng() }
  );

  return {
    lat: center.lat(),
    lng: center.lng(),
    radius: Math.max(300, Math.min(2500, radius * 0.85)),
  };
}

function isAreaAlreadyFetched(area) {
  return state.fetchedCircles.some((prev) => {
    const dist = haversineDistance(prev, area);
    // Only skip if we barely moved AND didn't zoom in closer (since Places caps results per query)
    const barelyMoved = dist < Math.min(220, prev.radius * 0.3);
    const notZoomedCloser = area.radius >= prev.radius * 0.72;
    return barelyMoved && notZoomedCloser;
  });
}

function scheduleAutoBarFetch() {
  clearTimeout(idleFetchTimer);

  const zoom = map.getZoom();
  if (zoom < MIN_AUTO_FETCH_ZOOM) {
    return;
  }

  const area = computeViewportSearchArea();
  if (!area || isAreaAlreadyFetched(area)) {
    return;
  }

  idleFetchTimer = setTimeout(() => {
    loadBarsForCurrentPosition({ force: false, silent: true });
  }, 380);
}

async function loadBarsForCurrentPosition({ force = false, silent = false } = {}) {
  if (!state.mapReady || !map) return;

  const zoom = map.getZoom();
  if (zoom < MIN_AUTO_FETCH_ZOOM) {
    if (!silent) {
      showToast('Zoom in closer to load bars in this area.');
    }
    updateVisibleBarCount();
    return;
  }

  const area = computeViewportSearchArea();
  const bounds = map.getBounds();
  if (!area || !bounds) return;

  if (!force && isAreaAlreadyFetched(area)) {
    updateVisibleBarCount();
    return;
  }

  if (state.isFetchingBars) {
    state.fetchPendingAfterCurrent = true;
    return;
  }

  state.isFetchingBars = true;
  state.fetchPendingAfterCurrent = false;
  dom.refreshAreaBtn.disabled = true;
  dom.pubCountPill.classList.add('is-loading');
  dom.pubCountText.textContent = 'Scanning area for bars…';

  try {
    // Multi-point distance-ranked sweep across the current viewport so bars on
    // streets like Lisburn Road or Great Victoria St aren't hidden by the 20-result cap
    const bars = await scanBarsInBounds(map, bounds);
    const prevCount = state.bars.length;
    const merged = mergeBarLists(state.bars, bars);
    setBars(merged);
    state.fetchedCircles.push(area);

    if (!silent) {
      const added = merged.length - prevCount;
      if (bars.length === 0) {
        showToast('No bars found right here — try zooming out or searching by name.');
      } else if (added > 0) {
        showToast(`Found ${added} more bar${added === 1 ? '' : 's'} in this area.`);
      } else {
        showToast(`All ${bars.length} nearby bars in this view are loaded.`);
      }
    }
  } catch (err) {
    console.warn('Google Places fetch failed:', err);
    showToast(
      `Places error: ${err.message}. Ensure Places API (New) is enabled on your key.`
    );
  } finally {
    state.isFetchingBars = false;
    dom.refreshAreaBtn.disabled = false;
    dom.pubCountPill.classList.remove('is-loading');
    updateVisibleBarCount();

    if (state.fetchPendingAfterCurrent) {
      state.fetchPendingAfterCurrent = false;
      scheduleAutoBarFetch();
    }
  }
}

function setBars(barArray) {
  state.bars = barArray;
  state.barById.clear();
  for (const bar of barArray) {
    state.barById.set(bar.id, bar);
  }
  syncMapMarkers();
  updateVisibleBarCount();
}

function updateVisibleBarCount() {
  if (!map || !state.mapReady || state.isFetchingBars) return;
  if (map.getZoom() < MIN_AUTO_FETCH_ZOOM) {
    dom.pubCountText.textContent = 'Zoom in to load bars';
    return;
  }
  const bounds = map.getBounds();
  if (!bounds) return;

  let inView = 0;
  for (const bar of state.bars) {
    if (bounds.contains(new google.maps.LatLng(bar.lat, bar.lng))) {
      inView++;
    }
  }
  dom.pubCountText.textContent = `${inView} bar${inView === 1 ? '' : 's'} in view`;
}

// ── Custom SVG Google Maps Markers ───────────────────────────────────────────
function getStopIndex(barId) {
  return state.crawl.findIndex((b) => b.id === barId);
}

function makeIdleBarIcon() {
  const svg = `
    <svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32">
      <defs>
        <linearGradient id="g" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="#FBBF24"/>
          <stop offset="100%" stop-color="#D97706"/>
        </linearGradient>
      </defs>
      <circle cx="16" cy="16" r="13.5" fill="url(#g)" stroke="#FFFDF9" stroke-width="2.5"/>
      <g transform="translate(8,8) scale(0.66)" fill="none" stroke="#FFFDF9" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round">
        <path d="M17 11h1a2.5 2.5 0 0 1 0 5h-1"/>
        <path d="M6 8v10a2 2 0 0 0 2 2h7a2 2 0 0 0 2-2V8Z"/>
        <path d="M6 8c0-2 1.5-3 3-2.5 1-1.5 3.5-1.5 4.5 0 1.5-.5 3.5.5 3.5 2.5"/>
      </g>
    </svg>
  `.trim();

  return {
    url: `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(svg)}`,
    scaledSize: new google.maps.Size(32, 32),
    anchor: new google.maps.Point(16, 16),
  };
}

function makeSelectedBarIcon(stopNumber) {
  const label = String(stopNumber);
  const fontSize = label.length > 1 ? 13 : 15;
  const svg = `
    <svg xmlns="http://www.w3.org/2000/svg" width="40" height="40" viewBox="0 0 40 40">
      <circle cx="20" cy="20" r="18" fill="#FFFDF9"/>
      <circle cx="20" cy="20" r="16" fill="#1C1917" stroke="#F59E0B" stroke-width="3"/>
      <text x="20" y="21" text-anchor="middle" dominant-baseline="central"
        font-family="Inter, Arial, sans-serif" font-weight="800" font-size="${fontSize}" fill="#FFFDF9">${label}</text>
    </svg>
  `.trim();

  return {
    url: `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(svg)}`,
    scaledSize: new google.maps.Size(40, 40),
    anchor: new google.maps.Point(20, 20),
  };
}

function syncMapMarkers() {
  if (!map || !state.mapReady) return;

  const idleIcon = makeIdleBarIcon();

  // Include both discovered bars and any restored crawl stops
  const allToRender = new Map();
  for (const bar of state.bars) allToRender.set(bar.id, bar);
  for (const bar of state.crawl) allToRender.set(bar.id, bar);

  for (const bar of allToRender.values()) {
    const stopIdx = getStopIndex(bar.id);
    const isSelected = stopIdx !== -1;
    const icon = isSelected ? makeSelectedBarIcon(stopIdx + 1) : idleIcon;
    const zIndex = isSelected ? 1000 + stopIdx : 10;

    const existing = markerById.get(bar.id);
    if (existing) {
      existing.setIcon(icon);
      existing.setZIndex(zIndex);
    } else {
      const marker = new google.maps.Marker({
        map,
        position: { lat: bar.lat, lng: bar.lng },
        title: bar.name,
        icon,
        zIndex,
        optimized: false,
      });

      marker.addListener('mouseover', () => {
        const currentIdx = getStopIndex(bar.id);
        hoverInfoWindow.setContent(buildHoverTooltipHtml(bar, currentIdx));
        hoverInfoWindow.open({ map, anchor: marker, shouldFocus: false });
      });

      marker.addListener('mouseout', () => {
        hoverInfoWindow.close();
      });

      marker.addListener('click', () => {
        hoverInfoWindow.close();
        handleBarMarkerClick(bar, marker);
      });

      markerById.set(bar.id, marker);
    }
  }
}

function buildHoverTooltipHtml(bar, stopIdx) {
  const badge =
    stopIdx !== -1
      ? `<span class="gm-tt-badge">Stop #${stopIdx + 1}</span>`
      : '<span class="gm-tt-hint">Click to add</span>';
  const rating = bar.rating
    ? `<span class="gm-tt-rating">★ ${bar.rating.toFixed(1)}${
        bar.ratingCount ? ` (${bar.ratingCount})` : ''
      }</span>`
    : '';
  const addr = bar.address
    ? `<div class="gm-tt-sub">${escapeHtml(bar.address)}</div>`
    : '';
  const busy = getBarBusyProfile(bar, state.busyDay);
  const busySummary =
    busy.currentStatus.level === 'closed'
      ? `Closed (${busy.dayName})`
      : `${busy.currentStatus.shortLabel} · Peak ${busy.peakWindow}`;

  return `
    <div class="gm-tooltip">
      <div class="gm-tt-row">
        <strong>${escapeHtml(bar.name)}</strong>
        ${badge}
      </div>
      ${rating ? `<div class="gm-tt-meta">${rating}</div>` : ''}
      ${addr}
      <div class="gm-tt-busy gm-tt-busy--${busy.currentStatus.level}">
        <span class="busy-dot"></span>
        <span>${escapeHtml(busySummary)}</span>
      </div>
    </div>
  `;
}

function handleBarMarkerClick(bar, marker) {
  const stopIdx = getStopIndex(bar.id);
  if (stopIdx === -1) {
    selectedInfoWindow.close();
    addBarToCrawl(bar);
  } else {
    if (!state.drawerOpen) {
      setDrawerOpen(true);
    }
    highlightDrawerCard(bar.id);
    showSelectedBarPopup(bar, stopIdx, marker);
  }
}

function showSelectedBarPopup(bar, stopIdx, marker) {
  const crawlStop = state.crawl[stopIdx] || bar;
  const rules = Array.isArray(crawlStop.rules) ? crawlStop.rules : [];
  const busy = getBarBusyProfile(crawlStop, state.busyDay);
  const placeUrl = buildGooglePlaceUrl(crawlStop);
  const content = document.createElement('div');
  content.className = 'pub-popup';
  const ratingHtml = bar.rating
    ? `<div class="popup-rating">★ ${bar.rating.toFixed(1)}${
        bar.ratingCount ? ` · ${bar.ratingCount.toLocaleString()} reviews` : ''
      }</div>`
    : '';
  const busyLine =
    busy.currentStatus.level === 'closed'
      ? `Closed (${busy.dayName})`
      : `${busy.currentStatus.label} · Peak ${busy.peakWindow}`;
  const busyHtml = `
    <div class="popup-busy">
      <div class="popup-busy-top">
        <span class="busy-status-badge busy--${busy.currentStatus.level}">
          <span class="busy-dot"></span>${escapeHtml(busyLine)}
        </span>
      </div>
      ${busy.hoursText ? `<div class="popup-hours">${busy.dayName}: ${escapeHtml(busy.hoursText)}</div>` : ''}
      <a class="popup-live-link" href="${escapeHtml(placeUrl)}" target="_blank" rel="noopener noreferrer">
        View live busyness on Google Maps ↗
      </a>
    </div>
  `;
  const rulesHtml =
    rules.length > 0
      ? `<div class="popup-rules">
          <div class="popup-rules-label">Bar Rules</div>
          <ul>${rules.map((r) => `<li>${escapeHtml(r)}</li>`).join('')}</ul>
        </div>`
      : '';

  content.innerHTML = `
    <div class="popup-header">
      <span class="popup-stop-pill">Stop #${stopIdx + 1}</span>
      <strong class="popup-title">${escapeHtml(bar.name)}</strong>
    </div>
    ${ratingHtml}
    ${bar.address ? `<div class="popup-addr">${escapeHtml(bar.address)}</div>` : ''}
    ${busyHtml}
    ${rulesHtml}
    <button type="button" class="popup-remove-btn">Remove from crawl</button>
  `;

  content.querySelector('.popup-remove-btn').addEventListener('click', () => {
    selectedInfoWindow.close();
    removeBarFromCrawl(bar.id);
  });

  selectedInfoWindow.setContent(content);
  selectedInfoWindow.open({ map, anchor: marker });
}

// ── Crawl Mutations ──────────────────────────────────────────────────────────
async function addBarToCrawl(bar) {
  if (getStopIndex(bar.id) !== -1) return;

  if (!state.barById.has(bar.id)) {
    state.bars.push(bar);
    state.barById.set(bar.id, bar);
  }

  state.crawl.push({ ...bar, rules: Array.isArray(bar.rules) ? bar.rules.slice() : [] });

  // Open right drawer automatically on the first clicked bar
  if (!state.drawerOpen) {
    setDrawerOpen(true);
  }

  // Enrich with detailed Google opening hours in the background if not yet present
  if (map && (!bar.openingPeriods || bar.openingPeriods.length === 0)) {
    fetchBarOpeningHours(map, bar).then((details) => {
      if (!details) return;
      const crawlStop = state.crawl.find((b) => b.id === bar.id);
      if (crawlStop) {
        Object.assign(crawlStop, details);
      }
      const cachedBar = state.barById.get(bar.id);
      if (cachedBar) {
        Object.assign(cachedBar, details);
      }
      persistCrawlState();
      renderCrawlList();
    });
  }

  // Instant Haversine TSP optimization when Auto-best path is enabled
  if (state.autoOptimize && state.crawl.length >= 3) {
    state.crawl = optimizeStopOrder(state.crawl, {
      roundTrip: state.roundTrip,
    });
  }

  persistCrawlState();
  renderAll();
  await updateRouteAndRefine({ refineOrderWithGoogle: state.autoOptimize });
}

function addRuleToBar(barId, rawText) {
  const text = rawText.trim();
  if (!text) return;

  const stop = state.crawl.find((b) => b.id === barId);
  if (!stop) return;
  if (!Array.isArray(stop.rules)) stop.rules = [];

  // Prevent exact duplicate rules on the same bar (case-insensitive)
  const exists = stop.rules.some((r) => r.toLowerCase() === text.toLowerCase());
  if (exists) {
    showToast(`"${text}" is already added to ${stop.name}.`);
    return;
  }

  stop.rules.push(text);
  persistCrawlState();
  renderCrawlList();
}

function removeRuleFromBar(barId, ruleIndex) {
  const stop = state.crawl.find((b) => b.id === barId);
  if (!stop || !Array.isArray(stop.rules)) return;
  stop.rules.splice(ruleIndex, 1);
  persistCrawlState();
  renderCrawlList();
}

async function removeBarFromCrawl(barId, { allowUndo = true } = {}) {
  const idx = getStopIndex(barId);
  if (idx === -1) return;

  const removed = state.crawl[idx];
  if (allowUndo) {
    state.undoSnapshot = {
      crawl: state.crawl.map((b) => ({ ...b, rules: (b.rules || []).slice() })),
      autoOptimize: state.autoOptimize,
    };
  }

  if (state.openRuleEditorBarId === barId) {
    state.openRuleEditorBarId = null;
  }
  if (state.openBusyBarId === barId) {
    state.openBusyBarId = null;
  }

  // Removing index 0 promotes index 1 into #1 automatically!
  state.crawl.splice(idx, 1);

  if (state.crawl.length === 0) {
    state.routeInfo = {
      path: [],
      legs: [],
      totalDistance: 0,
      totalDuration: 0,
      isEstimated: false,
      errorReason: null,
    };
    clearRouteOverlays();
    setDrawerOpen(false);
  }

  persistCrawlState();
  renderAll();

  if (allowUndo) {
    showToast(`Removed ${removed.name}`, {
      actionLabel: 'Undo',
      onAction: () => restoreUndoSnapshot(),
    });
  }

  if (state.crawl.length >= 2) {
    await updateRouteAndRefine({ refineOrderWithGoogle: false });
  }
}

async function restoreUndoSnapshot() {
  if (!state.undoSnapshot) return;
  state.crawl = state.undoSnapshot.crawl;
  state.autoOptimize = state.undoSnapshot.autoOptimize;
  state.undoSnapshot = null;
  if (state.crawl.length > 0) {
    setDrawerOpen(true);
  }
  persistCrawlState();
  renderAll();
  await updateRouteAndRefine({ refineOrderWithGoogle: false });
}

async function reorderCrawl(fromIndex, toIndex) {
  if (
    fromIndex === toIndex ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= state.crawl.length ||
    toIndex >= state.crawl.length
  ) {
    return;
  }

  const [moved] = state.crawl.splice(fromIndex, 1);
  state.crawl.splice(toIndex, 0, moved);

  if (state.autoOptimize) {
    state.autoOptimize = false;
    showToast('Custom order set — click Optimize anytime for shortest path.');
  }

  persistCrawlState();
  renderAll();
  await updateRouteAndRefine({ refineOrderWithGoogle: false });
}

async function runManualOptimize() {
  if (state.crawl.length < 3) {
    showToast('Add at least 3 bars to optimize the walking order.');
    return;
  }

  setRouteStatus('Finding best walking path from #1…', true);
  const matrix = await fetchGoogleWalkingMatrix(state.crawl);
  const beforeIds = state.crawl.map((b) => b.id).join(',');
  state.crawl = optimizeStopOrder(state.crawl, {
    matrix,
    roundTrip: state.roundTrip,
  });
  const afterIds = state.crawl.map((b) => b.id).join(',');

  state.autoOptimize = true;
  persistCrawlState();
  renderAll();
  await updateRouteAndRefine({ refineOrderWithGoogle: false });

  if (beforeIds === afterIds) {
    showToast('Your crawl is already in the shortest walking order!');
  } else {
    showToast('Optimized stop order for the shortest walk!');
  }
}

async function clearAllStops() {
  if (state.crawl.length === 0) return;

  state.undoSnapshot = {
    crawl: state.crawl.map((b) => ({ ...b, rules: (b.rules || []).slice() })),
    autoOptimize: state.autoOptimize,
  };
  state.crawl = [];
  state.openRuleEditorBarId = null;
  state.routeInfo = {
    path: [],
    legs: [],
    totalDistance: 0,
    totalDuration: 0,
    isEstimated: false,
    errorReason: null,
  };
  clearRouteOverlays();
  setDrawerOpen(false);
  persistCrawlState();
  renderAll();

  showToast('Cleared pub crawl', {
    actionLabel: 'Undo',
    onAction: () => restoreUndoSnapshot(),
  });
}

// ── Google Walking Pathfinder (1 -> 2 -> 3 ...) ──────────────────────────────
async function updateRouteAndRefine({ refineOrderWithGoogle = false } = {}) {
  const reqId = ++state.routeRequestId;

  if (!state.mapReady || state.crawl.length < 2) {
    state.routeInfo = {
      path: [],
      legs: [],
      totalDistance: 0,
      totalDuration: 0,
      isEstimated: false,
      errorReason: null,
    };
    clearRouteOverlays();
    setRouteStatus('');
    renderSummary();
    renderCrawlList();
    return;
  }

  setRouteStatus('Finding best walking path (1 → ' + state.crawl.length + ')…', true);

  // Refine stop order using real Google street-walking distances when Auto-best path is active
  if (refineOrderWithGoogle && state.crawl.length >= 3 && state.crawl.length <= 10) {
    const matrix = await fetchGoogleWalkingMatrix(state.crawl);
    if (reqId !== state.routeRequestId) return;
    if (matrix) {
      const optimized = optimizeStopOrder(state.crawl, {
        matrix,
        roundTrip: state.roundTrip,
      });
      const changed = optimized.some((b, i) => b.id !== state.crawl[i].id);
      if (changed) {
        state.crawl = optimized;
        persistCrawlState();
        syncMapMarkers();
      }
    }
  }

  const route = await fetchGoogleWalkingRoute(state.crawl, {
    roundTrip: state.roundTrip,
  });
  if (reqId !== state.routeRequestId) return;

  state.routeInfo = route;
  drawRouteOnMap(route);
  renderSummary();
  renderCrawlList();

  if (route.isEstimated) {
    setRouteStatus(
      'Direct estimate shown (enable Routes API on your key for street paths)',
      false
    );
  } else {
    setRouteStatus('');
  }
}

function clearRouteOverlays() {
  for (const overlay of routeOverlays) {
    overlay.setMap(null);
  }
  routeOverlays = [];
}

/**
 * Find the exact point halfway along a polyline path by cumulative street distance.
 */
function findPathMidpoint(path) {
  if (!path || path.length === 0) return null;
  if (path.length === 1) return path[0];

  const cumDist = [0];
  let total = 0;
  for (let i = 1; i < path.length; i++) {
    total += haversineDistance(path[i - 1], path[i]);
    cumDist.push(total);
  }

  if (total === 0) return path[0];
  const half = total / 2;

  for (let i = 1; i < path.length; i++) {
    if (cumDist[i] >= half) {
      const segLen = cumDist[i] - cumDist[i - 1];
      const frac = segLen > 0 ? (half - cumDist[i - 1]) / segLen : 0;
      return {
        lat: path[i - 1].lat + (path[i].lat - path[i - 1].lat) * frac,
        lng: path[i - 1].lng + (path[i].lng - path[i - 1].lng) * frac,
      };
    }
  }
  return path[Math.floor(path.length / 2)];
}

/**
 * Build a crisp pill badge icon reading "1 → 2", "2 → 3", etc., color-matched to its walking leg.
 */
function makeLegLabelIcon(labelText, color) {
  const width = Math.max(54, labelText.length * 8 + 18);
  const height = 24;
  const svg = `
    <svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
      <rect x="1.5" y="1.5" width="${width - 3}" height="${height - 3}" rx="10.5"
        fill="${color}" stroke="#FFFDF9" stroke-width="2.5"/>
      <text x="${width / 2}" y="${height / 2 + 0.5}" text-anchor="middle" dominant-baseline="central"
        font-family="Inter, Arial, sans-serif" font-weight="800" font-size="11.5" fill="#FFFDF9">${labelText}</text>
    </svg>
  `.trim();

  return {
    url: `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(svg)}`,
    scaledSize: new google.maps.Size(width, height),
    anchor: new google.maps.Point(width / 2, height / 2),
  };
}

function drawRouteOnMap(route) {
  clearRouteOverlays();
  if (!map || !route.legs || route.legs.length === 0) return;

  const stops = state.crawl;
  const placedMidpoints = [];

  route.legs.forEach((leg, legIdx) => {
    const legPath =
      Array.isArray(leg.path) && leg.path.length >= 2
        ? leg.path
        : [
            stops[legIdx],
            stops[(legIdx + 1) % stops.length],
          ].filter(Boolean);

    if (legPath.length < 2) return;

    const color = getLegColor(legIdx);
    const fromNum = legIdx + 1;
    const isLoopReturn = legIdx === stops.length - 1 && state.roundTrip;
    const toNum = isLoopReturn ? 1 : legIdx + 2;
    const labelText = `${fromNum} → ${toNum}`;
    const fromBar = stops[legIdx];
    const toBar = stops[isLoopReturn ? 0 : legIdx + 1];

    // White outer casing so overlapping/returning segments remain super crisp
    const casing = new google.maps.Polyline({
      map,
      path: legPath,
      geodesic: true,
      strokeColor: '#FFFDF9',
      strokeOpacity: 0.94,
      strokeWeight: 9,
      clickable: false,
      zIndex: 100 + legIdx * 2,
    });

    const lineOpts = {
      map,
      path: legPath,
      geodesic: true,
      strokeColor: color,
      strokeOpacity: route.isEstimated ? 0 : 0.95,
      strokeWeight: 4.8,
      clickable: false,
      zIndex: 101 + legIdx * 2,
    };

    if (route.isEstimated) {
      lineOpts.icons = [
        {
          icon: {
            path: 'M 0,-1 0,1',
            strokeOpacity: 0.95,
            strokeColor: color,
            scale: 3,
          },
          offset: '0',
          repeat: '14px',
        },
      ];
    }

    const mainLine = new google.maps.Polyline(lineOpts);
    routeOverlays.push(casing, mainLine);

    // Place a clear visual direction pill ("1 → 2") at the leg midpoint
    let midpoint = findPathMidpoint(legPath);
    if (midpoint) {
      // If another leg's label sits right on top (e.g. doubling back along the same street),
      // nudge this label cleanly so both "1 → 2" and "2 → 3" remain completely readable!
      const nearbyCount = placedMidpoints.filter(
        (pt) => haversineDistance(pt, midpoint) < 42
      ).length;
      if (nearbyCount > 0) {
        const angle = (nearbyCount * 1.9) % (Math.PI * 2);
        const offsetDeg = 0.00022 * nearbyCount;
        midpoint = {
          lat: midpoint.lat + Math.sin(angle) * offsetDeg,
          lng: midpoint.lng + Math.cos(angle) * offsetDeg * 1.4,
        };
      }
      placedMidpoints.push(midpoint);

      const pillMarker = new google.maps.Marker({
        map,
        position: midpoint,
        icon: makeLegLabelIcon(labelText, color),
        zIndex: 500 + legIdx,
        optimized: false,
        title: `Leg ${labelText}: ${fromBar?.name || ''} to ${toBar?.name || ''}`,
      });

      pillMarker.addListener('mouseover', () => {
        const walkSummary = `${formatDuration(leg.duration)} walk · ${formatDistance(
          leg.distance
        )}`;
        hoverInfoWindow.setContent(`
          <div class="gm-tooltip">
            <div class="gm-tt-row">
              <span class="gm-tt-leg-dot" style="background:${color}"></span>
              <strong>Leg ${labelText}</strong>
            </div>
            <div class="gm-tt-sub">${escapeHtml(fromBar?.name || '')} → ${escapeHtml(
          toBar?.name || ''
        )}</div>
            <div class="gm-tt-meta">${walkSummary}</div>
          </div>
        `);
        hoverInfoWindow.open({ map, anchor: pillMarker, shouldFocus: false });
      });

      pillMarker.addListener('mouseout', () => {
        hoverInfoWindow.close();
      });

      routeOverlays.push(pillMarker);
    }
  });
}

// ── UI Rendering ─────────────────────────────────────────────────────────────
function renderAll() {
  syncMapMarkers();
  renderDrawerChrome();
  renderSummary();
  renderCrawlList();
}

function setDrawerOpen(open) {
  state.drawerOpen = open;
  dom.drawer.classList.toggle('is-open', open);
  dom.drawer.setAttribute('aria-hidden', String(!open));
  document.body.classList.toggle('drawer-is-open', open);
  renderDrawerChrome();
}

function renderDrawerChrome() {
  const count = state.crawl.length;
  dom.onboardingHint.classList.toggle('hidden', count > 0 || !state.mapReady);
  dom.drawerReopenBtn.classList.toggle('hidden', state.drawerOpen || count === 0);
  dom.reopenCount.textContent = String(count);

  dom.autoOptimizeToggle.checked = state.autoOptimize;
  dom.roundTripToggle.checked = state.roundTrip;
  dom.optimizeNowBtn.classList.toggle(
    'hidden',
    state.autoOptimize || count < 3
  );

  dom.crawlTitleInput.value = state.crawlTitle;
  dom.fitRouteBtn.disabled = count === 0;
  dom.openGmapsBtn.disabled = count === 0;
  dom.shareBtn.disabled = count === 0;
  dom.clearAllBtn.disabled = count === 0;
}

function renderSummary() {
  const count = state.crawl.length;
  dom.summaryStops.textContent = String(count);

  if (count >= 2 && state.routeInfo.totalDistance > 0) {
    dom.summaryDistance.textContent = formatDistance(state.routeInfo.totalDistance);
    dom.summaryDuration.textContent = formatDuration(state.routeInfo.totalDuration);
  } else {
    dom.summaryDistance.textContent = count === 1 ? '0 m' : '—';
    dom.summaryDuration.textContent = count === 1 ? '0 min' : '—';
  }
}

function setRouteStatus(message, spinning = false) {
  if (!message) {
    dom.routeStatusBar.classList.add('hidden');
    dom.routeSpinner.classList.add('hidden');
    dom.routeStatusText.textContent = '';
    return;
  }
  dom.routeStatusBar.classList.remove('hidden');
  dom.routeSpinner.classList.toggle('hidden', !spinning);
  dom.routeStatusText.textContent = message;
}

function renderCrawlList() {
  const stops = state.crawl;
  dom.crawlList.innerHTML = '';

  const isEmpty = stops.length === 0;
  dom.drawerEmpty.classList.toggle('hidden', !isEmpty);
  dom.dragTip.classList.toggle('hidden', stops.length < 2);

  if (isEmpty) return;

  const legs = state.routeInfo.legs || [];

  stops.forEach((bar, idx) => {
    const li = document.createElement('li');
    li.className = 'stop-item';
    li.dataset.index = String(idx);
    li.dataset.barId = bar.id;

    const card = document.createElement('div');
    card.className = 'stop-card';
    card.draggable = true;
    card.dataset.index = String(idx);
    card.dataset.barId = bar.id;

    const roleTag =
      idx === 0
        ? '<span class="stop-role-badge start">Start</span>'
        : idx === stops.length - 1 && stops.length > 1 && !state.roundTrip
        ? '<span class="stop-role-badge finish">Last Stop</span>'
        : '';

    const ratingBadge = bar.rating
      ? `<span class="stop-rating">★ ${bar.rating.toFixed(1)}</span>`
      : '';

    const subText = bar.address || 'Google Places Bar';
    const rules = Array.isArray(bar.rules) ? bar.rules : [];
    const isEditorOpen = state.openRuleEditorBarId === bar.id;
    const isBusyOpen = state.openBusyBarId === bar.id;

    // Busy times summary & hourly histogram
    const busy = getBarBusyProfile(bar, state.busyDay);
    const sparklineBarsHtml = busy.hours
      .map((slot) => {
        const hPct = slot.open ? Math.max(18, slot.score) : 8;
        const isNow = busy.currentExtHour === slot.hour;
        return `<span class="spark-bar spark--${slot.level} ${
          isNow ? 'is-now' : ''
        }" style="height:${hPct}%"></span>`;
      })
      .join('');

    const busySummaryLabel =
      busy.currentStatus.level === 'closed'
        ? `Closed · ${busy.dayName}`
        : `${busy.currentStatus.shortLabel} · Peak ${busy.peakWindow}`;

    const dayTabsHtml = DAY_SHORT.map(
      (label, dayIdx) =>
        `<button type="button" class="busy-day-btn ${
          dayIdx === state.busyDay ? 'is-active' : ''
        }" data-day="${dayIdx}">${label}</button>`
    ).join('');

    const histogramBarsHtml = busy.hours
      .map((slot) => {
        const hPct = slot.open ? Math.max(12, slot.score) : 5;
        const isNow = busy.currentExtHour === slot.hour;
        const tip = slot.open
          ? `${formatHourLabel(slot.hour)} — ${slot.label} (~${slot.score}%)`
          : `${formatHourLabel(slot.hour)} — Closed`;
        return `
          <div class="busy-col" title="${escapeHtml(tip)}">
            <div class="busy-bar-track">
              <div class="busy-bar busy-bar--${slot.level} ${
          isNow ? 'is-now' : ''
        }" style="height:${hPct}%"></div>
            </div>
          </div>
        `;
      })
      .join('');

    const placeUrl = buildGooglePlaceUrl(bar);

    const rulesChipsHtml = rules
      .map(
        (rule, rIdx) => `
          <span class="rule-chip">
            <span class="rule-chip-text">${escapeHtml(rule)}</span>
            <button
              type="button"
              class="rule-chip-remove"
              data-rule-index="${rIdx}"
              title="Remove rule"
              aria-label="Remove rule ${escapeHtml(rule)}"
            >×</button>
          </span>
        `
      )
      .join('');

    const presetsHtml = RULE_PRESETS.map((preset) => {
      const alreadyAdded = rules.some(
        (r) => r.toLowerCase() === preset.toLowerCase()
      );
      return `<button type="button" class="rule-preset-btn ${
        alreadyAdded ? 'is-selected' : ''
      }" data-preset="${escapeHtml(preset)}" ${
        alreadyAdded ? 'disabled' : ''
      }>+ ${escapeHtml(preset)}</button>`;
    }).join('');

    card.innerHTML = `
      <div class="stop-card-main">
        <button
          type="button"
          class="drag-handle"
          title="Drag to reorder (or press Up/Down arrows)"
          aria-label="Reorder ${escapeHtml(bar.name)}"
        >
          <svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden="true">
            <circle cx="5.5" cy="3.5" r="1.25" />
            <circle cx="10.5" cy="3.5" r="1.25" />
            <circle cx="5.5" cy="8" r="1.25" />
            <circle cx="10.5" cy="8" r="1.25" />
            <circle cx="5.5" cy="12.5" r="1.25" />
            <circle cx="10.5" cy="12.5" r="1.25" />
          </svg>
        </button>

        <div class="stop-number" aria-label="Stop ${idx + 1}">${idx + 1}</div>

        <div class="stop-details">
          <div class="stop-name-row">
            <span class="stop-name">${escapeHtml(bar.name)}</span>
            ${roleTag}
          </div>
          <div class="stop-sub-row">
            ${ratingBadge}
            <span class="stop-address">${escapeHtml(subText)}</span>
          </div>
        </div>

        <button
          type="button"
          class="stop-remove-btn"
          title="Remove ${escapeHtml(bar.name)}"
          aria-label="Remove ${escapeHtml(bar.name)}"
        >
          <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round">
            <path d="M18 6 6 18M6 6l12 12" />
          </svg>
        </button>
      </div>

      <div class="stop-busy-area">
        <button
          type="button"
          class="busy-summary-btn ${isBusyOpen ? 'is-open' : ''}"
          title="View hourly busy times for ${escapeHtml(bar.name)}"
          aria-expanded="${String(isBusyOpen)}"
        >
          <span class="busy-status-badge busy--${busy.currentStatus.level}">
            <span class="busy-dot"></span>
            <span>${escapeHtml(busySummaryLabel)}</span>
          </span>
          <span class="busy-sparkline" aria-hidden="true">${sparklineBarsHtml}</span>
          <svg class="busy-chevron" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <polyline points="6 9 12 15 18 9" />
          </svg>
        </button>

        ${
          isBusyOpen
            ? `
          <div class="busy-panel">
            <div class="busy-day-tabs" role="tablist" aria-label="Day of week">
              ${dayTabsHtml}
            </div>
            <div class="busy-chart-wrap">
              <div class="busy-bars" aria-label="Hourly busyness from 12 PM to 1 AM">
                ${histogramBarsHtml}
              </div>
              <div class="busy-axis">
                <span>12p</span>
                <span>3p</span>
                <span>6p</span>
                <span>9p</span>
                <span>12a</span>
              </div>
            </div>
            <div class="busy-panel-footer">
              <span class="busy-meta-note">
                ${
                  busy.hoursText
                    ? `${busy.dayName}: ${escapeHtml(busy.hoursText)}`
                    : 'Est. from typical pub hours & popularity'
                }
              </span>
              <a
                class="busy-live-link"
                href="${escapeHtml(placeUrl)}"
                target="_blank"
                rel="noopener noreferrer"
                title="Open on Google Maps to check live Popular Times"
              >Live ↗</a>
            </div>
          </div>
        `
            : ''
        }
      </div>

      <div class="stop-rules-area">
        <div class="stop-rules-row">
          ${rulesChipsHtml}
          <button
            type="button"
            class="add-rule-toggle-btn ${isEditorOpen ? 'is-active' : ''}"
            title="Add pub crawl rules for ${escapeHtml(bar.name)}"
          >
            ${isEditorOpen ? 'Done' : rules.length > 0 ? '+ Add rule' : '+ Rule'}
          </button>
        </div>

        ${
          isEditorOpen
            ? `
          <div class="rule-editor">
            <form class="rule-editor-form">
              <input
                type="text"
                class="rule-editor-input"
                placeholder="Type a bar rule (e.g. Left hand only)…"
                maxlength="80"
                aria-label="New rule for ${escapeHtml(bar.name)}"
              />
              <button type="submit" class="rule-editor-submit">Add</button>
            </form>
            <div class="rule-presets">${presetsHtml}</div>
          </div>
        `
            : ''
        }
      </div>
    `;

    card.querySelector('.stop-details').addEventListener('click', () => {
      focusBarOnMap(bar);
    });

    card.querySelector('.stop-remove-btn').addEventListener('click', (e) => {
      e.stopPropagation();
      removeBarFromCrawl(bar.id);
    });

    // Busy times toggle + day switcher
    card.querySelector('.busy-summary-btn').addEventListener('click', (e) => {
      e.stopPropagation();
      state.openBusyBarId = isBusyOpen ? null : bar.id;
      renderCrawlList();
    });

    if (isBusyOpen) {
      card.querySelectorAll('.busy-day-btn').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          state.busyDay = Number(btn.dataset.day);
          renderCrawlList();
        });
      });
    }

    // Rule toggle button
    card.querySelector('.add-rule-toggle-btn').addEventListener('click', (e) => {
      e.stopPropagation();
      state.openRuleEditorBarId = isEditorOpen ? null : bar.id;
      renderCrawlList();
      if (!isEditorOpen) {
        const input = dom.crawlList.querySelector(
          `.stop-card[data-bar-id="${CSS.escape(bar.id)}"] .rule-editor-input`
        );
        if (input) input.focus();
      }
    });

    // Individual rule chip remove buttons
    card.querySelectorAll('.rule-chip-remove').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        removeRuleFromBar(bar.id, Number(btn.dataset.ruleIndex));
      });
    });

    // Rule editor form + quick-pick presets
    if (isEditorOpen) {
      const form = card.querySelector('.rule-editor-form');
      const input = card.querySelector('.rule-editor-input');

      form.addEventListener('submit', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const val = input.value.trim();
        if (!val) return;
        addRuleToBar(bar.id, val);
        const nextInput = dom.crawlList.querySelector(
          `.stop-card[data-bar-id="${CSS.escape(bar.id)}"] .rule-editor-input`
        );
        if (nextInput) nextInput.focus();
      });

      input.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          state.openRuleEditorBarId = null;
          renderCrawlList();
        }
      });

      card.querySelectorAll('.rule-preset-btn').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          addRuleToBar(bar.id, btn.dataset.preset);
        });
      });
    }

    card.querySelector('.drag-handle').addEventListener('keydown', (e) => {
      if (e.key === 'ArrowUp' && idx > 0) {
        e.preventDefault();
        reorderCrawl(idx, idx - 1);
      } else if (e.key === 'ArrowDown' && idx < stops.length - 1) {
        e.preventDefault();
        reorderCrawl(idx, idx + 1);
      }
    });

    attachDragHandlers(card, idx);
    li.appendChild(card);

    // Color-coded walking leg connector matching the map pill ("1 → 2")
    const hasNext = idx < stops.length - 1;
    const isLoopLeg = idx === stops.length - 1 && state.roundTrip && stops.length > 1;
    if (hasNext || isLoopLeg) {
      const leg = legs[idx];
      const legColor = getLegColor(idx);
      const legBadgeText = isLoopLeg ? `${idx + 1} → 1` : `${idx + 1} → ${idx + 2}`;
      const legLabel = leg
        ? `${formatDuration(leg.duration)} walk · ${formatDistance(leg.distance)}`
        : 'Calculating walk…';

      const legEl = document.createElement('div');
      legEl.className = 'stop-leg';
      legEl.innerHTML = `
        <span class="leg-line" style="border-left-color:${legColor}" aria-hidden="true"></span>
        <span class="leg-pill">
          <span class="leg-dir-badge" style="background:${legColor}">${legBadgeText}</span>
          <span>${legLabel}</span>
        </span>
      `;
      li.appendChild(legEl);
    }

    dom.crawlList.appendChild(li);
  });
}

function highlightDrawerCard(barId) {
  const card = dom.crawlList.querySelector(
    `.stop-card[data-bar-id="${CSS.escape(barId)}"]`
  );
  if (!card) return;
  card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  card.classList.remove('is-highlighted');
  void card.offsetWidth;
  card.classList.add('is-highlighted');
  setTimeout(() => card.classList.remove('is-highlighted'), 1200);
}

function focusBarOnMap(bar) {
  if (!map || !state.mapReady) return;
  map.panTo({ lat: bar.lat, lng: bar.lng });
  if (map.getZoom() < 16) {
    map.setZoom(16);
  }
  const marker = markerById.get(bar.id);
  if (marker) {
    const idx = getStopIndex(bar.id);
    showSelectedBarPopup(bar, idx, marker);
  }
}

function fitMapToCrawl() {
  if (!map || !state.mapReady || state.crawl.length === 0) return;
  if (state.crawl.length === 1) {
    focusBarOnMap(state.crawl[0]);
    return;
  }

  const bounds = new google.maps.LatLngBounds();
  if (state.routeInfo.path.length > 1) {
    for (const pt of state.routeInfo.path) bounds.extend(pt);
  } else {
    for (const b of state.crawl) bounds.extend({ lat: b.lat, lng: b.lng });
  }

  const padRight = state.drawerOpen && window.innerWidth > 768 ? 380 : 48;
  map.fitBounds(bounds, {
    top: 96,
    left: 48,
    bottom: 64,
    right: padRight,
  });
}

// ── Drag & Drop Reordering (HTML5 Mouse + Touch) ─────────────────────────────
let dragSourceIndex = null;
let dragDropPosition = null;

function clearDropIndicators() {
  dom.crawlList
    .querySelectorAll('.stop-card.drop-before, .stop-card.drop-after')
    .forEach((el) => el.classList.remove('drop-before', 'drop-after'));
}

function attachDragHandlers(card, index) {
  card.addEventListener('dragstart', (e) => {
    if (e.target.closest('.stop-remove-btn, .stop-rules-area, .stop-busy-area, input, a')) {
      e.preventDefault();
      return;
    }
    dragSourceIndex = index;
    card.classList.add('is-dragging');
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', String(index));
  });

  card.addEventListener('dragover', (e) => {
    if (dragSourceIndex === null) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';

    const rect = card.getBoundingClientRect();
    const placement = e.clientY < rect.top + rect.height / 2 ? 'before' : 'after';

    clearDropIndicators();
    if (index !== dragSourceIndex) {
      card.classList.add(placement === 'before' ? 'drop-before' : 'drop-after');
    }
    dragDropPosition = { targetIndex: index, placement };
  });

  card.addEventListener('dragleave', () => {
    card.classList.remove('drop-before', 'drop-after');
  });

  card.addEventListener('drop', (e) => {
    e.preventDefault();
    if (dragSourceIndex === null || !dragDropPosition) return;

    const from = dragSourceIndex;
    const { targetIndex, placement } = dragDropPosition;
    let to = placement === 'before' ? targetIndex : targetIndex + 1;
    if (from < to) to -= 1;

    dragSourceIndex = null;
    dragDropPosition = null;
    clearDropIndicators();

    if (from !== to) {
      reorderCrawl(from, to);
    }
  });

  card.addEventListener('dragend', () => {
    card.classList.remove('is-dragging');
    clearDropIndicators();
    dragSourceIndex = null;
    dragDropPosition = null;
  });

  // Touch drag support on handle
  const handle = card.querySelector('.drag-handle');
  handle.addEventListener(
    'touchstart',
    (e) => {
      if (e.touches.length !== 1) return;
      dragSourceIndex = index;
      card.classList.add('is-dragging');
    },
    { passive: true }
  );

  handle.addEventListener(
    'touchmove',
    (e) => {
      if (dragSourceIndex === null) return;
      e.preventDefault();
      const touch = e.touches[0];
      const el = document.elementFromPoint(touch.clientX, touch.clientY);
      const targetCard = el?.closest?.('.stop-card');
      clearDropIndicators();
      if (!targetCard) return;

      const targetIndex = Number(targetCard.dataset.index);
      const rect = targetCard.getBoundingClientRect();
      const placement = touch.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
      if (targetIndex !== dragSourceIndex) {
        targetCard.classList.add(
          placement === 'before' ? 'drop-before' : 'drop-after'
        );
      }
      dragDropPosition = { targetIndex, placement };
    },
    { passive: false }
  );

  handle.addEventListener('touchend', () => {
    card.classList.remove('is-dragging');
    clearDropIndicators();
    if (dragSourceIndex !== null && dragDropPosition) {
      const from = dragSourceIndex;
      const { targetIndex, placement } = dragDropPosition;
      let to = placement === 'before' ? targetIndex : targetIndex + 1;
      if (from < to) to -= 1;
      if (from !== to) {
        reorderCrawl(from, to);
      }
    }
    dragSourceIndex = null;
    dragDropPosition = null;
  });
}

// ── Search (Loaded Bars + Google Places & Geocoder) ──────────────────────────
let searchDebounce = null;

function handleSearchInput() {
  const query = dom.searchInput.value.trim();
  dom.searchClearBtn.classList.toggle('hidden', query.length === 0);

  if (!query) {
    closeSearchDropdown();
    return;
  }

  const lower = query.toLowerCase();
  const localMatches = state.bars
    .filter(
      (b) =>
        b.name.toLowerCase().includes(lower) ||
        (b.address && b.address.toLowerCase().includes(lower))
    )
    .slice(0, 5);

  renderSearchDropdown(localMatches, [], query);

  clearTimeout(searchDebounce);
  if (query.length >= 2 && state.mapReady) {
    searchDebounce = setTimeout(async () => {
      try {
        const remote = await searchLocationsAndBars(map, query);
        if (dom.searchInput.value.trim() !== query) return;
        const mergedBars = mergeBarLists(localMatches, remote.bars).slice(0, 7);
        renderSearchDropdown(mergedBars, remote.places, query);
      } catch {
        // Keep local matches
      }
    }, 280);
  }
}

function renderSearchDropdown(bars, places, query) {
  dom.searchResults.innerHTML = '';

  if (bars.length === 0 && places.length === 0) {
    dom.searchResults.innerHTML = `
      <div class="search-empty">No bars matching "${escapeHtml(query)}" yet — type a city or bar name to search Google Places.</div>
    `;
    dom.searchResults.classList.remove('hidden');
    return;
  }

  if (bars.length > 0) {
    const header = document.createElement('div');
    header.className = 'search-section-label';
    header.textContent = 'Venues & Bars';
    dom.searchResults.appendChild(header);

    for (const bar of bars) {
      const stopIdx = getStopIndex(bar.id);
      const item = document.createElement('div');
      item.className = 'search-item';
      item.setAttribute('role', 'option');
      const rating = bar.rating ? `★ ${bar.rating.toFixed(1)} · ` : '';
      item.innerHTML = `
        <div class="search-item-main">
          <div class="search-item-title">${escapeHtml(bar.name)}</div>
          <div class="search-item-sub">${rating}${escapeHtml(bar.address || 'Bar')}</div>
        </div>
        <button type="button" class="search-item-action ${stopIdx !== -1 ? 'is-added' : ''}">
          ${stopIdx !== -1 ? `#${stopIdx + 1}` : '+ Add'}
        </button>
      `;

      item.addEventListener('click', () => {
        closeSearchDropdown();
        dom.searchInput.blur();
        if (!state.barById.has(bar.id)) {
          setBars(mergeBarLists(state.bars, [bar]));
        }
        focusBarOnMap(bar);
        if (stopIdx === -1) {
          addBarToCrawl(bar);
        }
      });

      dom.searchResults.appendChild(item);
    }
  }

  if (places.length > 0) {
    const header = document.createElement('div');
    header.className = 'search-section-label';
    header.textContent = 'Move Map to Area';
    dom.searchResults.appendChild(header);

    for (const place of places) {
      const item = document.createElement('div');
      item.className = 'search-item';
      item.setAttribute('role', 'option');
      item.innerHTML = `
        <div class="search-item-main">
          <div class="search-item-title">${escapeHtml(place.shortName)}</div>
          <div class="search-item-sub">${escapeHtml(place.name)}</div>
        </div>
        <span class="search-item-go">Go →</span>
      `;

      item.addEventListener('click', () => {
        closeSearchDropdown();
        dom.searchInput.value = '';
        dom.searchClearBtn.classList.add('hidden');
        map.panTo({ lat: place.lat, lng: place.lng });
        map.setZoom(15);
      });

      dom.searchResults.appendChild(item);
    }
  }

  dom.searchResults.classList.remove('hidden');
}

function closeSearchDropdown() {
  dom.searchResults.classList.add('hidden');
}

// ── Persistence & Shareable URL ──────────────────────────────────────────────
function persistCrawlState() {
  const payload = {
    title: state.crawlTitle,
    autoOptimize: state.autoOptimize,
    roundTrip: state.roundTrip,
    crawl: state.crawl.map((b) => ({
      id: b.id,
      placeId: b.placeId || '',
      name: b.name,
      lat: b.lat,
      lng: b.lng,
      address: b.address || '',
      rating: b.rating ?? null,
      ratingCount: b.ratingCount ?? null,
      types: Array.isArray(b.types) ? b.types : ['bar'],
      openingPeriods: Array.isArray(b.openingPeriods) ? b.openingPeriods : [],
      weekdayDescriptions: Array.isArray(b.weekdayDescriptions)
        ? b.weekdayDescriptions
        : [],
      googleMapsUri: b.googleMapsUri || '',
      rules: Array.isArray(b.rules) ? b.rules : [],
    })),
  };

  try {
    localStorage.setItem(CRAWL_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage errors
  }
}

function restoreSavedCrawlData() {
  // 1. Check URL hash (#crawl=...)
  if (window.location.hash.startsWith('#crawl=')) {
    try {
      const encoded = window.location.hash.slice('#crawl='.length);
      const parsed = JSON.parse(decodeURIComponent(atob(encoded)));
      if (Array.isArray(parsed.c) && parsed.c.length > 0) {
        state.crawlTitle = parsed.t || 'Shared Pub Crawl';
        state.roundTrip = Boolean(parsed.r);
        state.autoOptimize = false;
        state.crawl = parsed.c.map(([id, name, lat, lng, address, rating, rules]) => ({
          id,
          name,
          lat,
          lng,
          address: address || '',
          rating: typeof rating === 'number' ? rating : null,
          rules: Array.isArray(rules) ? rules : [],
        }));
        return;
      }
    } catch {
      // Fall through to localStorage
    }
  }

  // 2. Check localStorage
  try {
    const raw = localStorage.getItem(CRAWL_STORAGE_KEY);
    if (!raw) return;
    const saved = JSON.parse(raw);
    if (saved.title) state.crawlTitle = saved.title;
    if (typeof saved.autoOptimize === 'boolean') state.autoOptimize = saved.autoOptimize;
    if (typeof saved.roundTrip === 'boolean') state.roundTrip = saved.roundTrip;
    if (Array.isArray(saved.crawl) && saved.crawl.length > 0) {
      state.crawl = saved.crawl.map((b) => ({
        ...b,
        rules: Array.isArray(b.rules) ? b.rules : [],
      }));
    }
  } catch {
    // Ignore corrupt storage
  }
}

async function shareCrawl() {
  if (state.crawl.length === 0) return;

  const compact = {
    t: state.crawlTitle,
    r: state.roundTrip ? 1 : 0,
    c: state.crawl.map((b) => [
      b.id,
      b.name,
      Number(b.lat.toFixed(5)),
      Number(b.lng.toFixed(5)),
      b.address || '',
      b.rating ?? null,
      Array.isArray(b.rules) && b.rules.length > 0 ? b.rules : undefined,
    ]),
  };

  const encoded = btoa(encodeURIComponent(JSON.stringify(compact)));
  const url = `${window.location.origin}${window.location.pathname}#crawl=${encoded}`;
  window.history.replaceState(null, '', `#crawl=${encoded}`);

  const lines = [
    `🍺 ${state.crawlTitle}`,
    ...state.crawl.map((b, i) => {
      const base = `${i + 1}. ${b.name}${b.address ? ` (${b.address})` : ''}`;
      const rules = Array.isArray(b.rules) && b.rules.length > 0
        ? `\n   Rules: ${b.rules.join(' · ')}`
        : '';
      return base + rules;
    }),
  ];
  if (state.routeInfo.totalDistance > 0) {
    lines.push(
      `🚶 ${formatDistance(state.routeInfo.totalDistance)} · ${formatDuration(
        state.routeInfo.totalDuration
      )} walk`
    );
  }
  lines.push(url);

  try {
    await navigator.clipboard.writeText(lines.join('\n'));
    showToast('Copied crawl itinerary & shareable link!');
  } catch {
    showToast('Shareable link updated in your browser address bar!');
  }
}

// ── API Key Modal Helpers ────────────────────────────────────────────────────
function openApiKeyModal({ allowDismiss = false } = {}) {
  dom.apiKeyInput.value = state.apiKey || '';
  dom.apiModalCloseBtn.classList.toggle('hidden', !allowDismiss);
  dom.apiModal.classList.remove('hidden');
  setTimeout(() => dom.apiKeyInput.focus(), 60);
}

function closeApiKeyModal() {
  dom.apiModal.classList.add('hidden');
  setApiModalError('');
}

function setApiModalError(msg) {
  if (!msg) {
    dom.apiKeyError.textContent = '';
    dom.apiKeyError.classList.add('hidden');
  } else {
    dom.apiKeyError.textContent = msg;
    dom.apiKeyError.classList.remove('hidden');
  }
}

function setApiModalBusy(busy) {
  dom.apiKeySubmitBtn.disabled = busy;
  dom.apiKeySubmitBtn.textContent = busy ? 'Connecting Google Maps…' : 'Launch Pub Crawl Map';
}

// ── Event Bindings ───────────────────────────────────────────────────────────
function bindUIEvents() {
  dom.apiKeyForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const key = dom.apiKeyInput.value.trim();
    if (!key) {
      setApiModalError('Please enter your Google Maps API key.');
      return;
    }

    if (state.mapReady && key !== state.apiKey) {
      // Changing key after SDK already loaded: save and reload cleanly so Google SDK re-initializes
      saveApiKey(key);
      window.location.reload();
      return;
    }

    bootGoogleMap(key);
  });

  dom.apiModalCloseBtn.addEventListener('click', closeApiKeyModal);
  dom.apiKeyBtn.addEventListener('click', () => {
    openApiKeyModal({ allowDismiss: state.mapReady });
  });

  dom.drawerCloseBtn.addEventListener('click', () => setDrawerOpen(false));
  dom.drawerReopenBtn.addEventListener('click', () => setDrawerOpen(true));

  dom.crawlTitleInput.addEventListener('input', (e) => {
    state.crawlTitle = e.target.value.trim() || 'Pub Crawl';
    persistCrawlState();
  });

  dom.autoOptimizeToggle.addEventListener('change', async (e) => {
    state.autoOptimize = e.target.checked;
    persistCrawlState();
    renderDrawerChrome();

    if (state.autoOptimize && state.crawl.length >= 3) {
      await runManualOptimize();
    }
  });

  dom.roundTripToggle.addEventListener('change', async (e) => {
    state.roundTrip = e.target.checked;
    if (state.autoOptimize && state.crawl.length >= 3) {
      state.crawl = optimizeStopOrder(state.crawl, {
        roundTrip: state.roundTrip,
      });
    }
    persistCrawlState();
    renderAll();
    await updateRouteAndRefine({ refineOrderWithGoogle: state.autoOptimize });
  });

  dom.optimizeNowBtn.addEventListener('click', runManualOptimize);
  dom.fitRouteBtn.addEventListener('click', fitMapToCrawl);

  dom.openGmapsBtn.addEventListener('click', () => {
    if (state.crawl.length === 0) return;
    const url = buildGoogleMapsExportUrl(state.crawl, state.roundTrip);
    window.open(url, '_blank', 'noopener,noreferrer');
  });

  dom.shareBtn.addEventListener('click', shareCrawl);
  dom.clearAllBtn.addEventListener('click', clearAllStops);

  dom.refreshAreaBtn.addEventListener('click', () => {
    loadBarsForCurrentPosition({ force: true, silent: false });
  });

  dom.mapStyleBtn.addEventListener('click', () => {
    if (!map) return;
    state.cleanMapStyle = !state.cleanMapStyle;
    map.setOptions({ styles: state.cleanMapStyle ? CLEAN_MAP_STYLES : [] });
    dom.mapStyleLabel.textContent = state.cleanMapStyle ? 'Standard Google' : 'Clean Map';
  });

  dom.locateBtn.addEventListener('click', () => {
    if (!map || !navigator.geolocation) {
      showToast('Geolocation is not available in your browser.');
      return;
    }
    dom.locateBtn.classList.add('is-busy');
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        dom.locateBtn.classList.remove('is-busy');
        map.panTo({ lat: pos.coords.latitude, lng: pos.coords.longitude });
        map.setZoom(15);
      },
      () => {
        dom.locateBtn.classList.remove('is-busy');
        showToast('Could not access your location.');
      },
      { timeout: 6000 }
    );
  });

  dom.searchInput.addEventListener('input', handleSearchInput);
  dom.searchInput.addEventListener('focus', () => {
    if (dom.searchInput.value.trim()) handleSearchInput();
  });
  dom.searchClearBtn.addEventListener('click', () => {
    dom.searchInput.value = '';
    dom.searchClearBtn.classList.add('hidden');
    closeSearchDropdown();
    dom.searchInput.focus();
  });

  document.addEventListener('click', (e) => {
    if (!e.target.closest('.search-box')) {
      closeSearchDropdown();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeSearchDropdown();
      if (state.mapReady && !dom.apiModal.classList.contains('hidden')) {
        closeApiKeyModal();
      }
    }
  });
}

// ── Toast Notifications ──────────────────────────────────────────────────────
function showToast(message, { actionLabel = null, onAction = null } = {}) {
  const toast = document.createElement('div');
  toast.className = 'toast';
  toast.innerHTML = `<span class="toast-msg">${escapeHtml(message)}</span>`;

  if (actionLabel && typeof onAction === 'function') {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast-action';
    btn.textContent = actionLabel;
    btn.addEventListener('click', () => {
      onAction();
      toast.remove();
    });
    toast.appendChild(btn);
  }

  dom.toastContainer.appendChild(toast);
  requestAnimationFrame(() => toast.classList.add('is-visible'));

  setTimeout(() => {
    toast.classList.remove('is-visible');
    setTimeout(() => toast.remove(), 250);
  }, 4400);
}

// ── Helpers ──────────────────────────────────────────────────────────────────
function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Boot the app
init();
