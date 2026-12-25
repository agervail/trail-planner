import { nodeKey } from './geo.js';

const CACHE_PREFIX = 'tp_ele_v2_';
const REQUEST_TIMEOUT_MS = 30000;

const PROVIDERS = [
  {
    name: 'Open-Meteo',
    batchSize: 100,
    buildUrl: (pts) =>
      'https://api.open-meteo.com/v1/elevation?latitude=' +
      pts.map((p) => p.lat.toFixed(4)).join(',') +
      '&longitude=' +
      pts.map((p) => p.lon.toFixed(4)).join(','),
    parse: (data) => (Array.isArray(data.elevation) ? data.elevation : null),
  },
  {
    name: 'open-elevation',
    batchSize: 100,
    buildUrl: (pts) =>
      'https://api.open-elevation.com/api/v1/lookup?locations=' +
      pts.map((p) => p.lat.toFixed(4) + ',' + p.lon.toFixed(4)).join('|'),
    parse: (data) =>
      Array.isArray(data.results) ? data.results.map((r) => (r ? r.elevation : null)) : null,
  },
];

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchWithTimeout(fetchFn, url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchFn(url, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export function makeCache(storage) {
  return {
    get(key) {
      try {
        const v = storage.getItem(CACHE_PREFIX + key);
        return v === null ? null : parseFloat(v);
      } catch {
        return null;
      }
    },
    set(key, value) {
      try {
        storage.setItem(CACHE_PREFIX + key, String(value));
      } catch {
        /* quota dépassé : on ignore */
      }
    },
  };
}

export async function sampleElevations(points, options = {}) {
  const {
    cache = null,
    fetchFn = fetch,
    delayMs = 400,
    onProgress = null,
    onStatus = null,
    maxRetries = 2,
    requestTimeoutMs = REQUEST_TIMEOUT_MS,
    sleepFn = sleep,
  } = options;
  const results = new Array(points.length).fill(null);
  const missing = [];
  points.forEach((p, i) => {
    const key = nodeKey(p.lat, p.lon, 4);
    const cached = cache ? cache.get(key) : null;
    if (cached !== null && isFinite(cached)) results[i] = cached;
    else missing.push(i);
  });
  const total = missing.length;
  const batchSize = PROVIDERS[0].batchSize;
  let done = 0;

  for (let b = 0; b < missing.length; b += batchSize) {
    const batch = missing.slice(b, b + batchSize);
    const batchPts = batch.map((i) => points[i]);
    let batchResult = null;
    let lastError = null;

    for (let attempt = 0; attempt <= maxRetries && !batchResult; attempt++) {
      for (const provider of PROVIDERS) {
        try {
          const res = await fetchWithTimeout(fetchFn, provider.buildUrl(batchPts), requestTimeoutMs);
          if (res.status === 429 || !res.ok) {
            lastError = new Error(provider.name + ' HTTP ' + res.status);
            continue;
          }
          const elevations = provider.parse(await res.json());
          if (!elevations || elevations.length !== batchPts.length) {
            lastError = new Error(provider.name + ' : réponse invalide');
            continue;
          }
          batchResult = { elevations, provider: provider.name };
          break;
        } catch (e) {
          lastError = e && e.name === 'AbortError' ? new Error('délai dépassé') : e;
        }
      }
      if (!batchResult && attempt < maxRetries) {
        if (onStatus) onStatus('Altitude : services occupés, nouvelle tentative…');
        await sleepFn(delayMs * 2 * (attempt + 1));
      }
    }

    if (!batchResult) {
      throw new Error(
        `Service d'altitude injoignable (${lastError ? lastError.message : 'erreur inconnue'}). ` +
          'Réessayez dans un instant ; vos activités et réglages sont conservés.'
      );
    }

    batchResult.elevations.forEach((ele, j) => {
      const idx = batch[j];
      if (ele != null && isFinite(ele)) {
        results[idx] = ele;
        if (cache) cache.set(nodeKey(points[idx].lat, points[idx].lon, 4), ele);
      }
    });
    done += batch.length;
    if (onProgress) onProgress(done, total);
    if (onStatus && batchResult.provider !== PROVIDERS[0].name) {
      onStatus(`Altitude via ${batchResult.provider} (secours)…`);
    }
    if (b + batchSize < missing.length) await sleepFn(delayMs);
  }
  return results;
}

export function assignElevations(graph, elevations) {
  graph.nodes.forEach((n, i) => {
    n.ele = elevations[i] ?? null;
  });
}

export function interpolateElevations(graph, ways) {
  for (const w of ways) {
    const ids = [];
    for (const g of w.geometry || []) {
      const id = graph.index.get(nodeKey(g.lat, g.lon));
      if (id !== undefined && (ids.length === 0 || ids[ids.length - 1] !== id)) ids.push(id);
    }
    const known = ids
      .map((id, i) => ({ i, ele: graph.nodes[id].ele }))
      .filter((k) => k.ele != null);
    if (!known.length) continue;
    for (let k = 0; k < ids.length; k++) {
      const node = graph.nodes[ids[k]];
      if (node.ele != null) continue;
      const prev = known.filter((p) => p.i < k).pop();
      const next = known.find((p) => p.i > k);
      if (prev && next) {
        node.ele = prev.ele + ((next.ele - prev.ele) * (k - prev.i)) / (next.i - prev.i);
      } else if (prev) node.ele = prev.ele;
      else if (next) node.ele = next.ele;
    }
  }
}
