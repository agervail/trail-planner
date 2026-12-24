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
];

export async function fetchTrailWays(lat, lon, radius, includeRoads, fetchFn = fetch) {
  const query = buildOverpassQuery(lat, lon, radius, includeRoads);
  let lastError = null;
  for (const url of ENDPOINTS) {
    try {
      const res = await fetchFn(url, {
        method: 'POST',
        body: 'data=' + encodeURIComponent(query),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      });
      if (!res.ok) throw new Error('Overpass HTTP ' + res.status);
      const data = await res.json();
      const ways = (data.elements || [])
        .filter((el) => el.type === 'way' && el.geometry && el.geometry.length >= 2)
        .map((el) => ({
          tags: el.tags || {},
          geometry: el.geometry.map((g) => ({ lat: g.lat, lon: g.lon })),
        }));
      if (!ways.length) throw new Error('Aucun chemin trouvé dans cette zone');
      return ways;
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError || new Error('Erreur Overpass');
}
