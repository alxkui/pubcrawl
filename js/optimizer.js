/**
 * Route optimization utilities for finding the shortest walking order
 * starting from Stop #1 (pub index 0).
 *
 * - Exact Held-Karp Dynamic Programming for <= 11 stops (< 2ms in browser)
 * - Nearest-Neighbor + 2-opt local search for > 11 stops
 */

const EARTH_RADIUS_M = 6371000;

/**
 * Haversine distance between two coordinates in meters.
 */
export function haversineDistance(a, b) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);

  const sinDLat = Math.sin(dLat / 2);
  const sinDLng = Math.sin(dLng / 2);
  const h =
    sinDLat * sinDLat +
    Math.cos(lat1) * Math.cos(lat2) * sinDLng * sinDLng;

  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Build a pairwise cost matrix from stops using Haversine distances.
 */
export function buildHaversineMatrix(stops) {
  const n = stops.length;
  const matrix = Array.from({ length: n }, () => new Array(n).fill(0));
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const d = haversineDistance(stops[i], stops[j]);
      matrix[i][j] = d;
      matrix[j][i] = d;
    }
  }
  return matrix;
}

/**
 * Compute total cost of an index order given a cost matrix.
 */
export function orderCost(order, matrix, roundTrip = false) {
  let total = 0;
  for (let i = 0; i < order.length - 1; i++) {
    total += matrix[order[i]][order[i + 1]];
  }
  if (roundTrip && order.length > 1) {
    total += matrix[order[order.length - 1]][order[0]];
  }
  return total;
}

/**
 * Exact Held-Karp DP starting at index 0.
 * Returns optimal permutation of [0, 1, ..., n-1] with order[0] === 0.
 */
function heldKarp(matrix, roundTrip = false) {
  const n = matrix.length;
  if (n <= 2) {
    return Array.from({ length: n }, (_, i) => i);
  }

  const size = 1 << n;
  // Flat typed arrays for high speed & low memory
  const dp = new Float64Array(size * n);
  dp.fill(Infinity);
  const parent = new Int16Array(size * n);
  parent.fill(-1);

  dp[1 * n + 0] = 0; // mask = {0}, ended at 0

  for (let mask = 1; mask < size; mask += 2) {
    // Only masks containing bit 0
    for (let u = 0; u < n; u++) {
      if (!(mask & (1 << u))) continue;
      const curCost = dp[mask * n + u];
      if (curCost === Infinity) continue;

      for (let v = 1; v < n; v++) {
        if (mask & (1 << v)) continue;
        const nextMask = mask | (1 << v);
        const nextCost = curCost + matrix[u][v];
        const idx = nextMask * n + v;
        if (nextCost < dp[idx]) {
          dp[idx] = nextCost;
          parent[idx] = u;
        }
      }
    }
  }

  const fullMask = size - 1;
  let bestEnd = 1;
  let bestCost = Infinity;

  for (let u = 1; u < n; u++) {
    let cost = dp[fullMask * n + u];
    if (roundTrip) {
      cost += matrix[u][0];
    }
    if (cost < bestCost) {
      bestCost = cost;
      bestEnd = u;
    }
  }

  // Reconstruct path
  const path = new Array(n);
  let mask = fullMask;
  let curr = bestEnd;
  for (let i = n - 1; i >= 0; i--) {
    path[i] = curr;
    const prev = parent[mask * n + curr];
    mask ^= 1 << curr;
    curr = prev;
  }

  return path;
}

/**
 * Nearest-neighbor starting at 0, followed by 2-opt refinement.
 */
function twoOptOptimize(matrix, roundTrip = false) {
  const n = matrix.length;
  const visited = new Uint8Array(n);
  const order = [0];
  visited[0] = 1;

  for (let step = 1; step < n; step++) {
    const last = order[order.length - 1];
    let bestNext = -1;
    let bestDist = Infinity;
    for (let j = 1; j < n; j++) {
      if (!visited[j] && matrix[last][j] < bestDist) {
        bestDist = matrix[last][j];
        bestNext = j;
      }
    }
    order.push(bestNext);
    visited[bestNext] = 1;
  }

  let improved = true;
  let iterations = 0;
  const maxIterations = 250;

  while (improved && iterations < maxIterations) {
    improved = false;
    iterations++;
    const currentCost = orderCost(order, matrix, roundTrip);

    for (let i = 1; i < n - 1; i++) {
      for (let k = i + 1; k < n; k++) {
        // Reverse segment [i..k]
        const candidate = order.slice();
        let left = i;
        let right = k;
        while (left < right) {
          const tmp = candidate[left];
          candidate[left] = candidate[right];
          candidate[right] = tmp;
          left++;
          right--;
        }
        const candCost = orderCost(candidate, matrix, roundTrip);
        if (candCost + 1e-6 < currentCost) {
          for (let m = 0; m < n; m++) order[m] = candidate[m];
          improved = true;
          break;
        }
      }
      if (improved) break;
    }
  }

  return order;
}

/**
 * Find the best stop order starting at stops[0].
 * Accepts an optional precomputed pairwise cost matrix (e.g., OSRM walking durations);
 * defaults to Haversine distances.
 */
export function optimizeStopOrder(stops, { matrix = null, roundTrip = false } = {}) {
  const n = stops.length;
  if (n <= 2) {
    return stops.slice();
  }

  const costMatrix = matrix || buildHaversineMatrix(stops);
  const bestIndices =
    n <= 11
      ? heldKarp(costMatrix, roundTrip)
      : twoOptOptimize(costMatrix, roundTrip);

  return bestIndices.map((idx) => stops[idx]);
}

/**
 * Format meters to human-readable distance string.
 */
export function formatDistance(meters) {
  if (!Number.isFinite(meters) || meters < 0) return '0 m';
  if (meters < 1000) {
    return `${Math.round(meters / 10) * 10 || Math.round(meters)} m`;
  }
  return `${(meters / 1000).toFixed(2)} km`;
}

/**
 * Format seconds to human-readable walking duration.
 */
export function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '0 min';
  const mins = Math.max(1, Math.round(seconds / 60));
  if (mins < 60) {
    return `${mins} min`;
  }
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem > 0 ? `${hrs} hr ${rem} min` : `${hrs} hr`;
}
