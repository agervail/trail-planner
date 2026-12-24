import { nodeKey } from './geo.js';

const CACHE_PREFIX = 'tp_ele_v1_';
const API_URL = 'https://api.opentopodata.org/v1/srtm30m?locations=';

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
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
    batchSize = 100,
    delayMs = 1100,
    onProgress = null,
    maxRetries = 2,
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
  let done = 0;
  for (let b = 0; b < missing.length; b += batchSize) {
    const batch = missing.slice(b, b + batchSize);
    const locations = batch.map((i) => nodeKey(points[i].lat, points[i].lon, 4)).join('|');
    let data = null;
    for (let attempt = 0; attempt <= maxRetries && !data; attempt++) {
      try {
        const res = await fetchFn(API_URL + locations);
        if (res.status === 429) {
          await sleep(delayMs * 2);
          continue;
        }
        if (!res.ok) throw new Error('OpenTopoData HTTP ' + res.status);
        data = await res.json();
      } catch (e) {
        if (attempt === maxRetries) throw e;
        await sleep(delayMs);
      }
    }
    if (data && Array.isArray(data.results)) {
      data.results.forEach((r, j) => {
        const idx = batch[j];
        if (r && r.elevation != null && isFinite(r.elevation)) {
          results[idx] = r.elevation;
          if (cache) cache.set(nodeKey(points[idx].lat, points[idx].lon, 4), r.elevation);
        }
      });
    }
    done += batch.length;
    if (onProgress) onProgress(done, total);
    if (b + batchSize < missing.length) await sleep(delayMs);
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
