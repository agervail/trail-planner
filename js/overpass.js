import { zoneKey } from './zone-cache.js';

export function buildOverpassQuery(lat, lon, radius, includeRoads) {
  const around = `(around:${Math.round(radius)},${lat.toFixed(6)},${lon.toFixed(6)})`;
  const paths = `way["highway"~"^(path|footway|track|trail|steps|pedestrian)$"]${around};`;
  const roads = includeRoads
    ? `way["highway"~"^(service|unclassified|residential|living_street|tertiary)$"]${around};`
    : '';
  return `[out:json][timeout:25];(${paths}${roads});out geom;`;
}

const ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://z.overpass-api.de/api/interpreter',
  'https://lz4.overpass-api.de/api/interpreter',
];

const RETRIABLE_STATUS = [429, 502, 503, 504];
const REQUEST_TIMEOUT_MS = 35000;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function parseWays(data) {
  return (data.elements || [])
    .filter((el) => el.type === 'way' && el.geometry && el.geometry.length >= 2)
    .map((el) => ({
      tags: el.tags || {},
      geometry: el.geometry.map((g) => ({ lat: g.lat, lon: g.lon })),
    }));
}

async function fetchWithTimeout(fetchFn, url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchFn(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function tryEndpoints(query, fetchFn, timeoutMs) {
  let error = null;
  let retriable = false;
  for (const url of ENDPOINTS) {
    try {
      const res = await fetchWithTimeout(
        fetchFn,
        url,
        {
          method: 'POST',
          body: 'data=' + encodeURIComponent(query),
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        },
        timeoutMs
      );
      if (RETRIABLE_STATUS.includes(res.status)) {
        error = new Error('Overpass HTTP ' + res.status);
        retriable = true;
        continue;
      }
      if (!res.ok) {
        error = new Error('Overpass HTTP ' + res.status);
        retriable = false;
        continue;
      }
      const ways = parseWays(await res.json());
      if (!ways.length) {
        error = new Error('Aucun chemin trouvé dans cette zone');
        retriable = false;
        continue;
      }
      return { ways };
    } catch (e) {
      error = e && e.name === 'AbortError' ? new Error('délai de connexion dépassé') : e;
      retriable = true;
    }
  }
  return { error, retriable };
}

function friendlyError(error) {
  const detail = error ? error.message : 'erreur inconnue';
  if (/HTTP (429|502|503|504)/.test(detail) || /délai/.test(detail)) {
    return new Error(
      `Les serveurs publics Overpass sont saturés ou en panne en ce moment (${detail}) — ce n'est ni votre appareil ni vos réglages, et vos activités sont conservées. Réessayez dans quelques minutes ; au besoin, réduisez la durée cible ou décochez « Autoriser les petites routes ».`
    );
  }
  if (/Aucun chemin/.test(detail)) return error;
  return new Error(
    `Impossible de récupérer les chemins OpenStreetMap (${detail}). Vérifiez votre connexion puis réessayez.`
  );
}

export async function fetchTrailWays(lat, lon, radius, includeRoads, fetchFn = fetch, options = {}) {
  if (typeof fetchFn === 'object') {
    options = fetchFn;
    fetchFn = options.fetchFn || fetch;
  }
  const {
    retries = 1,
    retryDelayMs = 8000,
    onStatus = null,
    sleepFn = sleep,
    requestTimeoutMs = REQUEST_TIMEOUT_MS,
    cache = null,
    onWays = null,
  } = options;

  const configs = [];
  if (includeRoads) configs.push({ roads: true, radius });
  configs.push({
    roads: false,
    radius,
    label: includeRoads ? 'Nouvelle tentative avec une requête allégée (sans les petites routes)…' : null,
  });
  if (radius > 1200) {
    const reduced = Math.max(600, Math.round(radius * 0.6));
    configs.push({
      roads: false,
      radius: reduced,
      last: true,
      label: `Nouvelle tentative avec une zone réduite (${(reduced / 1000).toFixed(1)} km) pour alléger la requête…`,
    });
  }

  let outcome = { error: new Error('erreur inconnue'), retriable: false };
  for (const cfg of configs) {
    if (cfg.label && onStatus) onStatus(cfg.label);
    if (cache) {
      const hit = cache.findWays(lat, lon, cfg.radius, cfg.roads);
      if (hit) {
        if (onStatus) onStatus('Chemins récupérés depuis le cache local (aucun appel Overpass).');
        if (onWays) onWays(hit.key);
        return hit.ways;
      }
    }
    const query = buildOverpassQuery(lat, lon, cfg.radius, cfg.roads);
    const rounds = cfg.last ? 0 : retries;
    for (let round = 0; round <= rounds; round++) {
      outcome = await tryEndpoints(query, fetchFn, requestTimeoutMs);
      if (outcome.ways) {
        if (cache) {
          const key = zoneKey(lat, lon, cfg.radius, cfg.roads);
          cache.putWays(key, outcome.ways);
          if (onWays) onWays(key);
        }
        return outcome.ways;
      }
      if (!outcome.retriable) break;
      if (round < rounds) {
        if (onStatus) {
          onStatus(
            `Overpass surchargé (${outcome.error.message}), nouvelle tentative dans ${Math.round(retryDelayMs / 1000)} s…`
          );
        }
        await sleepFn(retryDelayMs * (round + 1));
      }
    }
    if (!outcome.retriable) break;
  }
  throw friendlyError(outcome.error);
}
