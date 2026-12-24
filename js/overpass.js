export function buildOverpassQuery(lat, lon, radius, includeRoads) {
  const around = `(around:${Math.round(radius)},${lat.toFixed(6)},${lon.toFixed(6)})`;
  const paths = `way["highway"~"^(path|footway|track|trail|steps|pedestrian)$"]${around};`;
  const roads = includeRoads
    ? `way["highway"~"^(service|unclassified|residential|living_street)$"]${around};`
    : '';
  return `[out:json][timeout:25];(${paths}${roads});out geom;`;
}

const ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
];

const RETRIABLE_STATUS = [429, 502, 503, 504];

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

async function tryEndpoints(query, fetchFn) {
  let error = null;
  let retriable = false;
  for (const url of ENDPOINTS) {
    try {
      const res = await fetchFn(url, {
        method: 'POST',
        body: 'data=' + encodeURIComponent(query),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      });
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
      error = e;
      retriable = true;
    }
  }
  return { error, retriable };
}

function friendlyError(error) {
  const detail = error ? error.message : 'erreur inconnue';
  if (/HTTP (429|502|503|504)/.test(detail)) {
    return new Error(
      `Serveurs Overpass surchargés ou trop lents (${detail}). Réessayez dans une minute ; vous pouvez aussi réduire la durée cible (zone de recherche plus petite) ou décocher « Autoriser les petites routes ».`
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
  const { retries = 1, retryDelayMs = 5000, onStatus = null, sleepFn = sleep } = options;
  const variants = includeRoads ? [true, false] : [false];
  let outcome = { error: new Error('erreur inconnue'), retriable: false };

  for (let v = 0; v < variants.length; v++) {
    const query = buildOverpassQuery(lat, lon, radius, variants[v]);
    for (let round = 0; round <= retries; round++) {
      outcome = await tryEndpoints(query, fetchFn);
      if (outcome.ways) return outcome.ways;
      if (!outcome.retriable) break;
      const lastRound = round === retries;
      const lastVariant = v === variants.length - 1;
      if (lastRound && lastVariant) break;
      if (!lastRound) {
        if (onStatus) {
          onStatus(
            `Overpass surchargé (${outcome.error.message}), nouvelle tentative dans ${Math.round(retryDelayMs / 1000)} s…`
          );
        }
        await sleepFn(retryDelayMs * (round + 1));
      } else if (onStatus) {
        onStatus('Nouvelle tentative avec une requête allégée (sans les petites routes)…');
      }
    }
    if (!outcome.retriable) break;
  }
  throw friendlyError(outcome.error);
}
