import { nodeKey } from './geo.js';

const CACHE_PREFIX = 'tp_ele_v3_';
const REQUEST_TIMEOUT_MS = 30000;
const TERRARIUM_ZOOM = 13;
const TERRARIUM_URL = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/';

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

export function lonLatToGlobalPixel(lat, lon, zoom) {
  const scale = 2 ** zoom * 256;
  const x = ((lon + 180) / 360) * scale;
  const latRad = (lat * Math.PI) / 180;
  const y =
    ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * scale;
  return { x, y };
}

export function decodeTerrarium(r, g, b) {
  return r * 256 + g + b / 256 - 32768;
}

export function sampleTileBilinear(tile, fx, fy) {
  const x = Math.min(Math.max(fx, 0), tile.width - 1);
  const y = Math.min(Math.max(fy, 0), tile.height - 1);
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = Math.min(x0 + 1, tile.width - 1);
  const y1 = Math.min(y0 + 1, tile.height - 1);
  const dx = x - x0;
  const dy = y - y0;
  const ele = (px, py) => {
    const i = (py * tile.width + px) * 4;
    return decodeTerrarium(tile.data[i], tile.data[i + 1], tile.data[i + 2]);
  };
  const e00 = ele(x0, y0);
  const e10 = ele(x1, y0);
  const e01 = ele(x0, y1);
  const e11 = ele(x1, y1);
  return (e00 * (1 - dx) + e10 * dx) * (1 - dy) + (e01 * (1 - dx) + e11 * dx) * dy;
}

async function browserLoadTile(url, fetchFn, timeoutMs) {
  const res = await fetchWithTimeout(fetchFn, url, timeoutMs);
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const blob = await res.blob();
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bitmap, 0, 0);
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
  if (bitmap.close) bitmap.close();
  return { data: img.data, width: img.width, height: img.height };
}

export async function sampleElevationsTerrarium(points, options = {}) {
  const {
    loadTile = null,
    fetchFn = fetch,
    onProgress = null,
    requestTimeoutMs = REQUEST_TIMEOUT_MS,
    zoom = TERRARIUM_ZOOM,
    delayMs = 50,
    sleepFn = sleep,
  } = options;
  const loader = loadTile || ((url) => browserLoadTile(url, fetchFn, requestTimeoutMs));
  const groups = new Map();
  points.forEach((p, i) => {
    const g = lonLatToGlobalPixel(p.lat, p.lon, zoom);
    const tx = Math.floor(g.x / 256);
    const ty = Math.floor(g.y / 256);
    const key = zoom + '/' + tx + '/' + ty;
    if (!groups.has(key)) groups.set(key, { tx, ty, indices: [] });
    groups.get(key).indices.push(i);
  });
  const results = new Array(points.length).fill(null);
  const tiles = new Map();
  let done = 0;
  for (const [key, grp] of groups) {
    let tile = tiles.get(key);
    if (!tile) {
      tile = await loader(TERRARIUM_URL + key + '.png');
      tiles.set(key, tile);
      if (delayMs > 0) await sleepFn(delayMs);
    }
    for (const i of grp.indices) {
      const g = lonLatToGlobalPixel(points[i].lat, points[i].lon, zoom);
      results[i] = sampleTileBilinear(tile, g.x - grp.tx * 256, g.y - grp.ty * 256);
    }
    done += grp.indices.length;
    if (onProgress) onProgress(done, points.length);
  }
  return results;
}

async function sampleElevationsBatchApi(points, options = {}) {
  const {
    fetchFn = fetch,
    delayMs = 400,
    onProgress = null,
    onStatus = null,
    maxRetries = 2,
    requestTimeoutMs = REQUEST_TIMEOUT_MS,
    sleepFn = sleep,
  } = options;
  const results = new Array(points.length).fill(null);
  const batchSize = PROVIDERS[0].batchSize;
  let done = 0;
  for (let b = 0; b < points.length; b += batchSize) {
    const batchPts = points.slice(b, b + batchSize);
    let batchResult = null;
    let lastError = null;
    for (let attempt = 0; attempt <= maxRetries && !batchResult; attempt++) {
      for (const provider of PROVIDERS) {
        try {
          const res = await fetchWithTimeout(
            fetchFn,
            provider.buildUrl(batchPts),
            requestTimeoutMs
          );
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
      throw new Error(lastError ? lastError.message : 'erreur inconnue');
    }
    batchResult.elevations.forEach((ele, j) => {
      if (ele != null && isFinite(ele)) results[b + j] = ele;
    });
    done += batchPts.length;
    if (onProgress) onProgress(done, points.length);
    if (onStatus && batchResult.provider !== PROVIDERS[0].name) {
      onStatus(`Altitude via ${batchResult.provider} (secours)…`);
    }
    if (b + batchSize < points.length) await sleepFn(delayMs);
  }
  return results;
}

export async function sampleElevations(points, options = {}) {
  const { cache = null, onProgress = null, onStatus = null } = options;
  const results = new Array(points.length).fill(null);
  const byKey = new Map();
  points.forEach((p, i) => {
    const key = nodeKey(p.lat, p.lon, 4);
    const cached = cache ? cache.get(key) : null;
    if (cached !== null && isFinite(cached)) {
      results[i] = cached;
      return;
    }
    if (!byKey.has(key)) byKey.set(key, { point: p, indices: [] });
    byKey.get(key).indices.push(i);
  });
  const entries = [...byKey.values()];
  if (!entries.length) return results;
  const unique = entries.map((e) => e.point);

  const fillFromUnique = (uniqueResults) => {
    uniqueResults.forEach((ele, u) => {
      if (ele == null || !isFinite(ele)) return;
      for (const idx of entries[u].indices) results[idx] = ele;
      if (cache) cache.set(nodeKey(unique[u].lat, unique[u].lon, 4), ele);
    });
  };

  const errors = [];
  const terrariumAvailable = options.loadTile || typeof document !== 'undefined';
  if (terrariumAvailable) {
    try {
      if (onStatus) onStatus(`Altitude : tuiles terrain pour ${unique.length} points…`);
      const uniqueResults = await sampleElevationsTerrarium(unique, {
        loadTile: options.loadTile || null,
        fetchFn: options.fetchFn || fetch,
        onProgress,
        requestTimeoutMs: options.requestTimeoutMs,
        sleepFn: options.sleepFn,
        delayMs: options.tileDelayMs ?? 50,
      });
      const okCount = uniqueResults.filter((e) => e != null && isFinite(e)).length;
      if (okCount < unique.length * 0.5) throw new Error('tuiles incomplètes');
      fillFromUnique(uniqueResults);
      return results;
    } catch (e) {
      errors.push('tuiles terrain : ' + (e && e.message ? e.message : String(e)));
      if (onStatus) onStatus('Tuiles terrain indisponibles, essai des API altitude…');
    }
  }

  try {
    const uniqueResults = await sampleElevationsBatchApi(unique, options);
    fillFromUnique(uniqueResults);
    return results;
  } catch (e) {
    errors.push(e && e.message ? e.message : String(e));
  }
  throw new Error(
    `Service d'altitude injoignable (${errors.join(' | ')}). ` +
      'Réessayez dans un instant ; vos activités et réglages sont conservés.'
  );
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
