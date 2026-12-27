const WAYS_PREFIX = 'tp_ways_v2_';
const TTL_MS = 7 * 24 * 3600 * 1000;
const MAX_ENTRIES = 12;
const MAX_GRAPHS = 4;
const COVER_MARGIN_M = 200;

export function zoneKey(lat, lon, radius, includeRoads) {
  return (
    lat.toFixed(3) +
    '_' +
    lon.toFixed(3) +
    '_' +
    Math.round(radius) +
    '_' +
    (includeRoads ? '1' : '0')
  );
}

function parseZoneKey(key) {
  const parts = key.split('_');
  if (parts.length !== 4) return null;
  const radius = Number(parts[2]);
  if (!isFinite(radius)) return null;
  return { lat: parts[0], lon: parts[1], radius, roads: parts[3] === '1' };
}

export function makeZoneCache(storage, options = {}) {
  const {
    ttlMs = TTL_MS,
    maxEntries = MAX_ENTRIES,
    maxGraphs = MAX_GRAPHS,
    now = () => Date.now(),
  } = options;
  const graphs = new Map();
  const canEnumerate = typeof storage.key === 'function' && typeof storage.length === 'number';

  function removeEntry(key) {
    try {
      storage.removeItem(WAYS_PREFIX + key);
    } catch {
      return;
    }
  }

  function readRaw(key) {
    try {
      const raw = storage.getItem(WAYS_PREFIX + key);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || !Array.isArray(parsed.v)) return null;
      if (now() - (parsed.t || 0) > ttlMs) {
        removeEntry(key);
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  function listEntries() {
    const list = [];
    if (!canEnumerate) return list;
    for (let i = 0; i < storage.length; i++) {
      const full = storage.key(i);
      if (!full || !full.startsWith(WAYS_PREFIX)) continue;
      const key = full.slice(WAYS_PREFIX.length);
      const parsed = readRaw(key);
      if (parsed) list.push({ key, t: parsed.t || 0, ways: parsed.v });
    }
    return list;
  }

  function evictOldest(count) {
    const sorted = listEntries().sort((a, b) => a.t - b.t);
    for (let i = 0; i < count && i < sorted.length; i++) removeEntry(sorted[i].key);
  }

  function findWays(lat, lon, radius, includeRoads) {
    const exactKey = zoneKey(lat, lon, radius, includeRoads);
    const exact = readRaw(exactKey);
    if (exact) return { key: exactKey, ways: exact.v };
    if (!canEnumerate) return null;
    const reqLat = lat.toFixed(3);
    const reqLon = lon.toFixed(3);
    const reqRadius = Math.round(radius);
    let best = null;
    for (const e of listEntries()) {
      const p = parseZoneKey(e.key);
      if (!p || p.lat !== reqLat || p.lon !== reqLon || p.roads !== includeRoads) continue;
      if (p.radius < reqRadius + COVER_MARGIN_M) continue;
      if (best && p.radius >= best.radius) continue;
      best = { key: e.key, radius: p.radius, ways: e.ways };
    }
    return best ? { key: best.key, ways: best.ways } : null;
  }

  function putWays(key, ways) {
    const raw = JSON.stringify({ t: now(), v: ways });
    try {
      storage.setItem(WAYS_PREFIX + key, raw);
    } catch {
      evictOldest(Math.ceil(maxEntries / 2));
      try {
        storage.setItem(WAYS_PREFIX + key, raw);
      } catch {
        return;
      }
    }
    const count = listEntries().length;
    if (count > maxEntries) evictOldest(count - maxEntries);
  }

  function getGraph(key) {
    return graphs.get(key) || null;
  }

  function setGraph(key, graph) {
    graphs.delete(key);
    graphs.set(key, graph);
    while (graphs.size > maxGraphs) graphs.delete(graphs.keys().next().value);
  }

  return { findWays, putWays, getGraph, setGraph };
}
