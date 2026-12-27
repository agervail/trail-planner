import assert from 'node:assert/strict';
import { haversine, bearing, angleDiff, mulberry32, nodeKey } from '../js/geo.js';
import { elevationStats, movingTimeSec, timeWeightedAvg } from '../js/profile.js';
import { parseGpx } from '../js/gpx.js';
import { parseFit } from '../js/fit.js';
import { computeActivityStats, detectSport, findDuplicate } from '../js/activity.js';
import {
  fitModel,
  predictMinutes,
  expectedDistanceKm,
  medianAscentRatio,
  estimateLthr,
} from '../js/model.js';
import { buildGraph, dijkstra, nearestNode, snapToNetwork, networkComponents, surfaceFactor } from '../js/graph.js';
import { buildOverpassQuery, fetchTrailWays } from '../js/overpass.js';
import { makeZoneCache, zoneKey } from '../js/zone-cache.js';
import {
  sampleElevations,
  sampleElevationsTerrarium,
  interpolateElevations,
  makeCache,
  lonLatToGlobalPixel,
  decodeTerrarium,
  sampleTileBilinear,
} from '../js/elevation.js';
import { generateLoops, loopToGpx, selectLoops, orientStartWithAscent, returnEdgeCost, computeRepetitionRatio } from '../js/loops.js';
import { computeLoopProfile, sampleLoopProfile, slopeColor } from '../js/loop-profile.js';
import { buildFit } from './fit-builder.js';

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log('ok   - ' + name);
  } catch (e) {
    failed++;
    console.error('FAIL - ' + name + '\n       ' + e.message);
  }
}

async function testAsync(name, fn) {
  try {
    await fn();
    passed++;
    console.log('ok   - ' + name);
  } catch (e) {
    failed++;
    console.error('FAIL - ' + name + '\n       ' + (e.stack || e.message));
  }
}

function approx(actual, expected, tol, label) {
  assert.ok(
    Math.abs(actual - expected) <= tol,
    `${label || 'valeur'} : attendu ${expected} ± ${tol}, obtenu ${actual}`
  );
}

console.log('--- geo ---');
test('haversine Paris-Lyon ~ 392 km', () => {
  const d = haversine(48.8566, 2.3522, 45.764, 4.8357);
  approx(d, 392000, 6000, 'distance');
});
test('bearing nord / est', () => {
  approx(bearing(0, 0, 1, 0), 0, 1e-6, 'nord');
  approx(bearing(0, 0, 0, 1), 90, 1e-6, 'est');
});
test('angleDiff gère le bouclage 360°', () => {
  assert.equal(angleDiff(10, 350), 20);
  assert.equal(angleDiff(90, 90), 0);
});
test('mulberry32 déterministe et borné', () => {
  const a = mulberry32(42);
  const b = mulberry32(42);
  for (let i = 0; i < 5; i++) {
    const v = a();
    assert.equal(v, b());
    assert.ok(v >= 0 && v < 1);
  }
});

console.log('--- profile ---');
test('elevationStats : montée puis descente', () => {
  const { gain, loss } = elevationStats([0, 10, 20, 15, 5], 4);
  assert.equal(gain, 20);
  assert.equal(loss, 15);
});
test('elevationStats : filtre le bruit sous le seuil', () => {
  const { gain, loss } = elevationStats([0, 2, 1, 3, 2, 4], 4);
  assert.equal(gain, 4);
  assert.equal(loss, 0);
});
test('elevationStats : descente seule', () => {
  const { gain, loss } = elevationStats([10, 5, 0], 4);
  assert.equal(gain, 0);
  assert.equal(loss, 10);
});
test('elevationStats : creux puis remontée', () => {
  const { gain, loss } = elevationStats([0, 10, 5, 15], 4);
  assert.equal(gain, 20);
  assert.equal(loss, 5);
});
test('movingTimeSec exclut les arrêts', () => {
  const pts = [
    { lat: 0, lon: 0, time: 0 },
    { lat: 0, lon: 0.001, time: 10000 },
    { lat: 0, lon: 0.001, time: 70000 },
    { lat: 0, lon: 0.002, time: 80000 },
  ];
  assert.equal(movingTimeSec(pts), 20);
});
test('timeWeightedAvg', () => {
  approx(timeWeightedAvg([{ time: 0, value: 100 }, { time: 10000, value: 200 }]), 150, 1e-9, 'moyenne');
  assert.equal(timeWeightedAvg([{ time: 0, value: 140 }]), 140);
  assert.equal(timeWeightedAvg([]), null);
});

console.log('--- gpx ---');
const GPX_SAMPLE = `<?xml version="1.0" encoding="UTF-8"?>
<gpx xmlns="http://www.topografix.com/GPX/1/1" xmlns:gpxdata="http://www.cluetrust.com/XML/GPXDATA/1/0" creator="COROS Wearables" version="1.1">
 <trk>
  <name>Test Trail</name>
  <type>running</type>
  <trkseg>
   <trkpt lat="45.0000" lon="6.0000">
    <ele>1000</ele><time>2024-01-01T08:00:00Z</time>
    <extensions><gpxdata:hr>120</gpxdata:hr><gpxdata:distance>0.00</gpxdata:distance></extensions>
   </trkpt>
   <trkpt lat="45.0010" lon="6.0000">
    <ele>1010</ele><time>2024-01-01T08:00:10Z</time>
    <extensions><gpxdata:hr>140</gpxdata:hr><gpxdata:distance>111.19</gpxdata:distance></extensions>
   </trkpt>
   <trkpt lat="45.0020" lon="6.0000">
    <ele>1005</ele><time>2024-01-01T08:00:20Z</time>
    <extensions><gpxdata:hr>160</gpxdata:hr><gpxdata:distance>222.38</gpxdata:distance></extensions>
   </trkpt>
   <trkpt lat="45.0020" lon="6.0000">
    <ele>1005</ele><time>2024-01-01T08:01:20Z</time>
    <extensions><gpxdata:hr>150</gpxdata:hr><gpxdata:distance>222.38</gpxdata:distance></extensions>
   </trkpt>
   <trkpt lat="45.0030" lon="6.0000">
    <ele>1015</ele><time>2024-01-01T08:01:30Z</time>
    <extensions><gpxdata:hr>155</gpxdata:hr><gpxdata:distance>333.57</gpxdata:distance></extensions>
   </trkpt>
  </trkseg>
 </trk>
</gpx>`;

test('parseGpx : points, nom, type, extensions COROS', () => {
  const g = parseGpx(GPX_SAMPLE);
  assert.equal(g.name, 'Test Trail');
  assert.equal(g.type, 'running');
  assert.equal(g.points.length, 5);
  assert.equal(g.points[1].hr, 140);
  assert.equal(g.points[1].ele, 1010);
  assert.equal(g.points[1].distance, 111.19);
  assert.equal(g.points[1].time, Date.parse('2024-01-01T08:00:10Z'));
});

test('computeActivityStats sur GPX COROS', () => {
  const stats = computeActivityStats(parseGpx(GPX_SAMPLE), 'gpx');
  approx(stats.distanceKm, 0.33357, 1e-6, 'distance device');
  assert.equal(stats.ascentM, 20);
  assert.equal(stats.descentM, 5);
  assert.equal(stats.durationSec, 30);
  assert.equal(stats.elapsedSec, 90);
  assert.equal(stats.avgHr, 149);
  assert.equal(stats.maxHr, 160);
  assert.equal(stats.sport, 'course');
  assert.equal(stats.date, Date.parse('2024-01-01T08:00:00Z'));
});

test('detectSport', () => {
  assert.equal(detectSport('La Combe-de-Lancey Vélo tout terrain', 'Other'), 'vtt');
  assert.equal(detectSport('Randonnée du Mont Blanc', null), 'rando');
  assert.equal(detectSport('Test Trail', 'running'), 'course');
  assert.equal(detectSport('Sortie', 'Other'), 'autre');
  assert.equal(detectSport(null, null, 1), 'course');
  assert.equal(detectSport(null, null, 2), 'vtt');
});

test('findDuplicate : ré-imports détectés, vraies nouveautés conservées', () => {
  const base = {
    id: 'x', sport: 'course', distanceKm: 8.574, ascentM: 483, durationSec: 4314,
    avgHr: 156, maxHr: 179, date: 1763550000000, name: 'Trail', source: 'gpx',
  };
  const existing = [base];
  assert.ok(findDuplicate(existing, { ...base, id: 'y' }), 'même fichier ré-importé');
  assert.ok(
    findDuplicate(existing, { ...base, id: 'z', date: base.date + 30000, distanceKm: 8.6, source: 'fit' }),
    'même sortie importée en FIT (léger décalage de timestamp)'
  );
  assert.equal(findDuplicate(existing, { ...base, id: 'w', date: base.date + 86400000 }), null, 'autre jour');
  assert.equal(findDuplicate(existing, { ...base, id: 'v', distanceKm: 9.5 }), null, 'distance différente');
  assert.equal(findDuplicate(existing, { ...base, id: 'u', durationSec: 5000 }), null, 'durée différente');
  assert.equal(findDuplicate(existing, { ...base, id: 't', date: null, name: null }), null, 'sans date ni nom');
  assert.ok(findDuplicate([{ ...base, date: null }], { ...base, id: 's', date: null }), 'même nom sans date');
});

console.log('--- fit ---');
const FIT_BUFFER = buildFit({
  records: [
    { timestamp: 1000000, lat: 45.2, lon: 5.9, ele: 800, hr: 140, distance: 0 },
    { timestamp: 1000010, lat: 45.201, lon: 5.9, ele: 810, hr: 0xff, distance: 111.19 },
    { timestamp: 1000020, lat: 45.202, lon: 5.9, ele: 805, hr: 160, distance: 222.38 },
  ],
  session: {
    timestamp: 1000020,
    startTime: 1000000,
    elapsed: 90,
    timer: 80,
    distance: 222.38,
    avgHr: 150,
    maxHr: 175,
    ascent: 25,
    sport: 1,
  },
});

test('parseFit : records et session', () => {
  const fit = parseFit(FIT_BUFFER);
  assert.equal(fit.points.length, 3);
  approx(fit.points[0].lat, 45.2, 1e-6, 'lat');
  approx(fit.points[0].lon, 5.9, 1e-6, 'lon');
  assert.equal(fit.points[0].ele, 800);
  assert.equal(fit.points[0].hr, 140);
  assert.equal(fit.points[0].time, 631065600000 + 1000000 * 1000);
  assert.equal(fit.points[1].hr, null, 'valeur invalide 0xFF ignorée');
  assert.equal(fit.points[2].ele, 805);
  approx(fit.points[2].distance, 222.38, 1e-6, 'distance');
  assert.equal(fit.session.timer, 80);
  assert.equal(fit.session.elapsed, 90);
  approx(fit.session.distance, 222.38, 1e-6, 'distance session');
  assert.equal(fit.session.avgHr, 150);
  assert.equal(fit.session.maxHr, 175);
  assert.equal(fit.session.ascent, 25);
  assert.equal(fit.session.sport, 1);
});

test('parseFit rejette un buffer invalide', () => {
  assert.throws(() => parseFit(new Uint8Array([1, 2, 3]).buffer));
  assert.throws(() => parseFit(new Uint8Array(20).buffer));
});

test('computeActivityStats sur FIT', () => {
  const stats = computeActivityStats(parseFit(FIT_BUFFER), 'fit');
  approx(stats.distanceKm, 0.22238, 1e-6, 'distance');
  assert.equal(stats.ascentM, 10);
  assert.equal(stats.descentM, 5);
  assert.equal(stats.durationSec, 20);
  assert.equal(stats.avgHr, 150);
  assert.equal(stats.maxHr, 160);
  assert.equal(stats.sport, 'course');
});

console.log('--- model ---');
function makeActivity(id, sport, d, u, tHours, avgHr = null, maxHr = null) {
  return {
    id,
    sport,
    distanceKm: d,
    ascentM: u * 1000,
    durationSec: Math.round(tHours * 3600),
    avgHr,
    maxHr,
    date: null,
    source: 'gpx',
  };
}

test('fitModel retrouve les coefficients (sans FC)', () => {
  const acts = [
    makeActivity('a1', 'course', 10, 0.5, 0.22 * 10 + 1.5 * 0.5),
    makeActivity('a2', 'course', 5, 0.2, 0.22 * 5 + 1.5 * 0.2),
    makeActivity('a3', 'course', 15, 0.8, 0.22 * 15 + 1.5 * 0.8),
    makeActivity('a4', 'course', 8, 0.1, 0.22 * 8 + 1.5 * 0.1),
    makeActivity('a5', 'course', 12, 1.0, 0.22 * 12 + 1.5 * 1.0),
  ];
  const m = fitModel(acts, 'course', {});
  assert.equal(m.source, 'regression');
  assert.equal(m.hrNormalized, false);
  assert.equal(m.n, 5);
  approx(m.a, 0.22, 0.002, 'coef distance');
  approx(m.b, 1.5, 0.02, 'coef D+');
  approx(m.r2, 1, 0.001, 'R²');
});

test('fitModel normalise par la FC et prédit selon l\'effort', () => {
  const acts = [
    makeActivity('b1', 'course', 10, 0.5, 2.95, 136, 170),
    makeActivity('b2', 'course', 10, 0.5, (2.95 * 0.8) / 0.9, 153, 170),
    makeActivity('b3', 'course', 5, 0.2, 1.4, 136, 170),
    makeActivity('b4', 'course', 5, 0.2, (1.4 * 0.8) / 0.9, 153, 170),
  ];
  const m = fitModel(acts, 'course', { lthr: 170 });
  assert.equal(m.hrNormalized, true);
  approx(m.a, 0.22, 0.002, 'coef distance');
  approx(m.b, 1.5, 0.02, 'coef D+');
  approx(predictMinutes(m, 10, 500, 0.8), 177, 0.5, 'prédiction endurance');
  approx(predictMinutes(m, 10, 500, 0.9), (2.95 * 0.8 * 60) / 0.9, 0.5, 'prédiction soutenue');
  approx(expectedDistanceKm(m, 2.95, 0.8, 0.05), 10, 0.05, 'distance attendue');
  const d = expectedDistanceKm(m, 2.95, 0.9, 0.05);
  approx(predictMinutes(m, d, d * 0.05 * 1000, 0.9), 177, 0.5, 'cohérence inverse');
});

test('fitModel exclut les valeurs aberrantes', () => {
  const acts = [
    makeActivity('c1', 'course', 10, 0.5, 0.2 * 10 + 1.0 * 0.5),
    makeActivity('c2', 'course', 5, 0.2, 0.2 * 5 + 1.0 * 0.2),
    makeActivity('c3', 'course', 15, 0.8, 0.2 * 15 + 1.0 * 0.8),
    makeActivity('c4', 'course', 8, 0.1, 0.2 * 8 + 1.0 * 0.1),
    makeActivity('c5', 'course', 12, 1.0, 0.2 * 12 + 1.0 * 1.0),
    makeActivity('c6', 'course', 9, 0.3, 0.2 * 9 + 1.0 * 0.3),
    makeActivity('cOut', 'course', 11, 0.4, 9.5),
  ];
  const m = fitModel(acts, 'course', {});
  assert.deepEqual(m.excludedIds, ['cOut']);
  assert.equal(m.n, 6);
  approx(m.a, 0.2, 0.01, 'coef distance');
  approx(m.b, 1.0, 0.05, 'coef D+');
});

test('fitModel : Naismith sans activité, calibration provisoire avec une activité et filtrage par sport', () => {
  const m0 = fitModel([], 'course', {});
  assert.equal(m0.source, 'naismith');
  assert.equal(m0.a, 0.1);
  assert.equal(m0.b, 1.0);
  const acts = [makeActivity('v1', 'vtt', 20, 0.5, 2.0, 140, 180)];
  const m1 = fitModel(acts, 'course', {});
  assert.equal(m1.source, 'naismith', 'une activité VTT ne calibre pas la course');
  assert.equal(m1.n, 0);
  const m2 = fitModel(acts, 'vtt', {});
  assert.equal(m2.source, 'single');
  assert.equal(m2.n, 1);
  approx(m2.a / m2.b, 0.0667, 1e-4, 'proportions du preset vtt conservées');
  approx(predictMinutes(m2, 20, 500), 120, 1e-6, 'durée de la seule activité reproduite');
});

test('medianAscentRatio et estimateLthr', () => {
  const acts = [
    makeActivity('r1', 'course', 10, 1.0, 2),
    makeActivity('r2', 'course', 10, 0.5, 2),
    makeActivity('r3', 'course', 10, 2.0, 2),
  ];
  approx(medianAscentRatio(acts), 0.1, 1e-9, 'ratio médian');
  assert.equal(medianAscentRatio([]), 0.08);
  const hrActs = [makeActivity('h1', 'course', 10, 0.5, 2, 150, 180), makeActivity('h2', 'course', 10, 0.5, 2, 150, 190)];
  assert.equal(estimateLthr(hrActs, {}), Math.round(190 * 0.87));
  assert.equal(estimateLthr(hrActs, { lthr: 172 }), 172);
  assert.equal(estimateLthr(hrActs, { hrMax: 200 }), 174);
});

console.log('--- graph ---');
function gridWays() {
  const ways = [];
  const lats = [45, 45.005, 45.01, 45.015];
  const lons = [6, 6.005, 6.01, 6.015];
  for (const lat of lats) {
    ways.push({
      tags: { highway: 'path' },
      geometry: lons.map((lon) => ({ lat, lon })),
    });
  }
  for (const lon of lons) {
    ways.push({
      tags: { highway: 'path' },
      geometry: lats.map((lat) => ({ lat, lon })),
    });
  }
  return ways;
}

test('buildGraph déduplique les nœuds partagés', () => {
  const g = buildGraph([
    { tags: { highway: 'path' }, geometry: [{ lat: 0, lon: 0 }, { lat: 0, lon: 0.01 }, { lat: 0, lon: 0.02 }] },
    { tags: { highway: 'track' }, geometry: [{ lat: 0, lon: 0.01 }, { lat: 0.01, lon: 0.01 }] },
  ]);
  assert.equal(g.nodes.length, 4);
  assert.equal(g.adj.get(g.index.get(nodeKey(0, 0.01))).length, 3);
});

test('dijkstra plus court chemin et absence de chemin', () => {
  const g = buildGraph([
    { tags: { highway: 'path' }, geometry: [{ lat: 0, lon: 0 }, { lat: 0, lon: 0.01 }, { lat: 0, lon: 0.02 }] },
    { tags: { highway: 'track' }, geometry: [{ lat: 0, lon: 0.01 }, { lat: 0.01, lon: 0.01 }] },
    { tags: { highway: 'path' }, geometry: [{ lat: 0, lon: 0.02 }, { lat: 0.01, lon: 0.02 }, { lat: 0.01, lon: 0.01 }] },
  ]);
  const start = g.index.get(nodeKey(0, 0));
  const goal = g.index.get(nodeKey(0.01, 0.01));
  const res = dijkstra(g, start, goal, (e) => e.dist);
  assert.deepEqual(res.path, [start, g.index.get(nodeKey(0, 0.01)), goal]);
  assert.equal(dijkstra(g, start, 999, (e) => e.dist), null);
});

test('dijkstra respecte le sens unique', () => {
  const g = buildGraph([
    { tags: { highway: 'path', oneway: 'yes' }, geometry: [{ lat: 0, lon: 0 }, { lat: 0, lon: 0.01 }] },
  ]);
  const a = g.index.get(nodeKey(0, 0));
  const b = g.index.get(nodeKey(0, 0.01));
  assert.ok(dijkstra(g, a, b, (e) => e.dist));
  assert.equal(dijkstra(g, b, a, (e) => e.dist), null);
});

test('nearestNode et surfaceFactor', () => {
  const g = buildGraph(gridWays());
  const near = nearestNode(g, 45.0001, 6.0001);
  assert.equal(near.node.id, g.index.get(nodeKey(45, 6)));
  assert.ok(near.distance < 200);
  assert.equal(surfaceFactor('path'), 1);
  assert.equal(surfaceFactor('residential'), 1.7);
  assert.equal(surfaceFactor('inconnu'), 1.3);
  assert.ok(surfaceFactor('tertiary') > surfaceFactor('residential'));
});

function fragmentedWays() {
  const ways = [
    { tags: { highway: 'path' }, geometry: [{ lat: 45.0004, lon: 6.0 }, { lat: 45.0004, lon: 6.0005 }] },
  ];
  const lats = [45.0025, 45.003, 45.0035, 45.004, 45.0045];
  const lons = [6.0, 6.0025, 6.005, 6.0075, 6.01];
  for (const lat of lats) ways.push({ tags: { highway: 'path' }, geometry: lons.map((lon) => ({ lat, lon })) });
  for (const lon of lons) ways.push({ tags: { highway: 'path' }, geometry: lats.map((lat) => ({ lat, lon })) });
  return ways;
}

test('networkComponents et snapToNetwork : évite les fragments isolés', () => {
  const g = buildGraph(fragmentedWays());
  const comps = networkComponents(g);
  const lengths = [...new Set([...comps.values()].map((c) => c.lengthM))].sort((a, b) => b - a);
  assert.ok(lengths[0] > 5000, 'grande composante: ' + lengths[0].toFixed(0) + ' m');
  assert.ok(lengths[1] < 100, 'petit fragment: ' + lengths[1].toFixed(0) + ' m');
  const snap = snapToNetwork(g, 45.0, 6.0, 500);
  assert.ok(comps.get(snap.node.id).lengthM > 5000, 'accroché au grand réseau');
  assert.ok(snap.distance > 200, 'snap à distance: ' + snap.distance.toFixed(0) + ' m');
  const snapCourt = snapToNetwork(g, 45.0, 6.0, 100);
  assert.ok(comps.get(snapCourt.node.id).lengthM < 100, 'à portée courte, on garde le plus proche');
});

console.log('--- overpass ---');
test('buildOverpassQuery', () => {
  const q = buildOverpassQuery(45.2, 5.9, 1500, false);
  assert.ok(q.includes('around:1500,45.200000,5.900000'));
  assert.ok(q.includes('path|footway|track'));
  assert.ok(!q.includes('residential'));
  assert.ok(!q.includes('tertiary'));
  const q2 = buildOverpassQuery(45.2, 5.9, 1500, true);
  assert.ok(q2.includes('residential'));
  assert.ok(q2.includes('tertiary'));
  assert.ok(!q2.includes('primary') && !q2.includes('secondary'));
});

await testAsync('fetchTrailWays : parsing et repli sur endpoint secondaire', async () => {
  const payload = {
    elements: [
      { type: 'way', tags: { highway: 'path' }, geometry: [{ lat: 1, lon: 2 }, { lat: 1.001, lon: 2 }] },
      { type: 'node', lat: 1, lon: 2 },
    ],
  };
  let calls = 0;
  const fetchFn = async () => {
    calls++;
    if (calls === 1) throw new Error('endpoint HS');
    return { ok: true, json: async () => payload };
  };
  const ways = await fetchTrailWays(45, 6, 1000, false, fetchFn);
  assert.equal(calls, 2);
  assert.equal(ways.length, 1);
  assert.equal(ways[0].geometry.length, 2);
});

await testAsync('fetchTrailWays : réessaie après des 504 puis réussit', async () => {
  const payload = {
    elements: [
      { type: 'way', tags: { highway: 'path' }, geometry: [{ lat: 1, lon: 2 }, { lat: 1.001, lon: 2 }] },
    ],
  };
  let calls = 0;
  const statuses = [];
  const fetchFn = async () => {
    calls++;
    if (calls <= 5) return { ok: false, status: 504 };
    return { ok: true, status: 200, json: async () => payload };
  };
  const ways = await fetchTrailWays(45, 6, 1000, false, fetchFn, {
    retries: 1,
    sleepFn: async () => {},
    onStatus: (m) => statuses.push(m),
  });
  assert.equal(calls, 6, '5 endpoints en échec puis succès au round suivant');
  assert.equal(ways.length, 1);
  assert.ok(statuses.some((m) => m.includes('nouvelle tentative')));
});

await testAsync('fetchTrailWays : repli sans routes puis erreur explicite si 504 persistants', async () => {
  let calls = 0;
  const statuses = [];
  const fetchFn = async () => {
    calls++;
    return { ok: false, status: 504 };
  };
  await assert.rejects(
    () =>
      fetchTrailWays(45, 6, 1000, true, fetchFn, {
        retries: 0,
        sleepFn: async () => {},
        onStatus: (m) => statuses.push(m),
      }),
    (e) => /saturés/.test(e.message) && /petites routes/.test(e.message)
  );
  assert.equal(calls, 10, '5 endpoints × 2 variantes (avec puis sans routes)');
  assert.ok(statuses.some((m) => m.includes('allégée')));
});

await testAsync('fetchTrailWays : repli sur zone réduite si surcharge persistante', async () => {
  const payload = {
    elements: [
      { type: 'way', tags: { highway: 'path' }, geometry: [{ lat: 1, lon: 2 }, { lat: 1.001, lon: 2 }] },
    ],
  };
  let calls = 0;
  const bodies = [];
  const statuses = [];
  const fetchFn = async (url, opts) => {
    calls++;
    bodies.push(decodeURIComponent(opts.body));
    if (calls <= 5) return { ok: false, status: 504 };
    return { ok: true, status: 200, json: async () => payload };
  };
  const ways = await fetchTrailWays(45, 6, 3000, false, fetchFn, {
    retries: 0,
    sleepFn: async () => {},
    onStatus: (m) => statuses.push(m),
  });
  assert.equal(ways.length, 1);
  assert.equal(calls, 6, '5 endpoints en échec puis succès sur la zone réduite');
  assert.ok(bodies[5].includes('around:1800'), 'rayon réduit à 60 %');
  assert.ok(statuses.some((m) => m.includes('zone réduite')));
});

await testAsync('fetchTrailWays : erreur non retransmissible sans retry (forme options)', async () => {
  let calls = 0;
  const fetchFn = async () => {
    calls++;
    return { ok: false, status: 400 };
  };
  await assert.rejects(() =>
    fetchTrailWays(45, 6, 1000, false, { fetchFn, retries: 2, sleepFn: async () => {} })
  );
  assert.equal(calls, 5, 'aucun retry sur HTTP 400');
});

console.log('--- zone-cache ---');
test('zoneKey : format stable par zone et option routes', () => {
  assert.equal(zoneKey(45.1234, 6.5678, 1500, false), '45.123_6.568_1500_0');
  assert.equal(zoneKey(45.1234, 6.5678, 1500, true), '45.123_6.568_1500_1');
});

test('zone-cache : ignore les ways des versions précédentes', () => {
  const storage = fakeStorage();
  const key = zoneKey(45, 6, 1000, true);
  storage.setItem('tp_ways_v1_' + key, JSON.stringify({ t: 1000000, v: [{ v: 1 }] }));
  const cache = makeZoneCache(storage, { now: () => 1000000 });
  assert.equal(cache.findWays(45, 6, 1000, true), null);
});

test('zone-cache : findWays exact, recouvrement par zone plus large, option routes', () => {
  const cache = makeZoneCache(fakeStorage());
  const ways = [{ tags: { highway: 'path' }, geometry: [{ lat: 1, lon: 2 }, { lat: 1.001, lon: 2 }] }];
  cache.putWays(zoneKey(45, 6, 4000, false), ways);
  const exact = cache.findWays(45, 6, 4000, false);
  assert.ok(exact, 'clé exacte trouvée');
  assert.deepEqual(exact.ways, ways);
  const covering = cache.findWays(45, 6, 2000, false);
  assert.ok(covering, 'une zone plus large couvre une demande plus petite');
  assert.equal(covering.key, zoneKey(45, 6, 4000, false));
  assert.equal(cache.findWays(45, 6, 2000, true), null, 'option routes différente : pas de recouvrement');
  assert.equal(cache.findWays(45.01, 6, 2000, false), null, 'autre cellule : pas de recouvrement');
  assert.equal(cache.findWays(45, 6, 5000, false), null, 'demande plus grande que la zone en cache');
});

test('zone-cache : expiration après TTL', () => {
  let t = 1000000;
  const storage = fakeStorage();
  const cache = makeZoneCache(storage, { ttlMs: 1000, now: () => t });
  const key = zoneKey(45, 6, 1000, false);
  cache.putWays(key, [{ v: 1 }]);
  assert.ok(cache.findWays(45, 6, 1000, false));
  t += 2000;
  assert.equal(cache.findWays(45, 6, 1000, false), null, 'entrée expirée ignorée');
  assert.equal(storage.getItem('tp_ways_v2_' + key), null, 'entrée expirée supprimée');
});

test('zone-cache : éviction des entrées les plus anciennes au-delà du maximum', () => {
  let t = 0;
  const cache = makeZoneCache(fakeStorage(), { maxEntries: 2, now: () => ++t });
  cache.putWays(zoneKey(45, 6, 1000, false), [{ v: 1 }]);
  cache.putWays(zoneKey(46, 6, 1000, false), [{ v: 2 }]);
  cache.putWays(zoneKey(47, 6, 1000, false), [{ v: 3 }]);
  assert.equal(cache.findWays(45, 6, 1000, false), null, 'entrée la plus ancienne évincée');
  assert.ok(cache.findWays(46, 6, 1000, false));
  assert.ok(cache.findWays(47, 6, 1000, false));
});

test('zone-cache : graphe en mémoire avec éviction du plus ancien', () => {
  const cache = makeZoneCache(fakeStorage(), { maxGraphs: 2 });
  const g1 = { nodes: [1] };
  cache.setGraph('a', g1);
  cache.setGraph('b', { nodes: [2] });
  assert.equal(cache.getGraph('a'), g1);
  cache.setGraph('c', { nodes: [3] });
  assert.equal(cache.getGraph('a'), null, 'graphe le plus ancien évincé');
  assert.ok(cache.getGraph('b'));
  assert.ok(cache.getGraph('c'));
});

await testAsync('fetchTrailWays : le cache local évite tout second appel Overpass', async () => {
  const payload = {
    elements: [
      { type: 'way', tags: { highway: 'path' }, geometry: [{ lat: 1, lon: 2 }, { lat: 1.001, lon: 2 }] },
    ],
  };
  let calls = 0;
  const fetchFn = async () => {
    calls++;
    return { ok: true, status: 200, json: async () => payload };
  };
  const cache = makeZoneCache(fakeStorage());
  const keys = [];
  const options = { cache, onWays: (k) => keys.push(k) };
  const ways1 = await fetchTrailWays(45, 6, 1000, false, fetchFn, options);
  assert.equal(calls, 1);
  const ways2 = await fetchTrailWays(45, 6, 1000, false, fetchFn, options);
  assert.equal(calls, 1, 'second appel servi par le cache');
  assert.deepEqual(ways2, ways1);
  assert.deepEqual(keys, [zoneKey(45, 6, 1000, false), zoneKey(45, 6, 1000, false)]);
});

await testAsync('fetchTrailWays : une zone en cache plus large couvre une demande plus petite', async () => {
  const payload = {
    elements: [
      { type: 'way', tags: { highway: 'path' }, geometry: [{ lat: 1, lon: 2 }, { lat: 1.001, lon: 2 }] },
    ],
  };
  let calls = 0;
  const fetchFn = async () => {
    calls++;
    return { ok: true, status: 200, json: async () => payload };
  };
  const cache = makeZoneCache(fakeStorage());
  await fetchTrailWays(45, 6, 4000, false, fetchFn, { cache });
  assert.equal(calls, 1);
  await fetchTrailWays(45, 6, 2000, false, fetchFn, { cache });
  assert.equal(calls, 1, 'zone de 4 km en cache couvre la demande de 2 km');
  await fetchTrailWays(45, 6, 2000, true, fetchFn, { cache });
  assert.equal(calls, 2, 'option routes différente : nouvel appel');
  await fetchTrailWays(45.01, 6, 2000, false, fetchFn, { cache });
  assert.equal(calls, 3, 'autre cellule : nouvel appel');
});

await testAsync('fetchTrailWays : le repli sur zone réduite est caché sous sa propre clé', async () => {
  const payload = {
    elements: [
      { type: 'way', tags: { highway: 'path' }, geometry: [{ lat: 1, lon: 2 }, { lat: 1.001, lon: 2 }] },
    ],
  };
  let calls = 0;
  const fetchFn = async () => {
    calls++;
    if (calls <= 5) return { ok: false, status: 504 };
    return { ok: true, status: 200, json: async () => payload };
  };
  const cache = makeZoneCache(fakeStorage());
  const ways1 = await fetchTrailWays(45, 6, 3000, false, fetchFn, {
    retries: 0,
    sleepFn: async () => {},
    cache,
  });
  assert.equal(calls, 6, 'grande zone en échec puis zone réduite (1800 m) en succès');
  let calls2 = 0;
  const fetchFn2 = async () => {
    calls2++;
    return { ok: false, status: 504 };
  };
  const ways2 = await fetchTrailWays(45, 6, 3000, false, fetchFn2, {
    retries: 0,
    sleepFn: async () => {},
    cache,
  });
  assert.equal(calls2, 5, 'seule la grande zone est retentée, la zone réduite vient du cache');
  assert.deepEqual(ways2, ways1);
});

console.log('--- elevation ---');
function fakeStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    key: (i) => [...map.keys()][i] ?? null,
    get length() {
      return map.size;
    },
  };
}

await testAsync('sampleElevations : batching Open-Meteo, cache, progression', async () => {
  const points = [];
  for (let i = 0; i < 150; i++) points.push({ lat: 45 + i * 0.0001, lon: 6 });
  let calls = 0;
  const fetchFn = async (url) => {
    calls++;
    assert.ok(url.includes('api.open-meteo.com'), 'fournisseur primaire utilisé');
    const lats = url.split('latitude=')[1].split('&')[0].split(',');
    return { ok: true, status: 200, json: async () => ({ elevation: lats.map(() => 500) }) };
  };
  const storage = fakeStorage();
  const cache = makeCache(storage);
  const progress = [];
  const results = await sampleElevations(points, {
    cache,
    fetchFn,
    delayMs: 0,
    sleepFn: async () => {},
    onProgress: (d, t) => progress.push([d, t]),
  });
  assert.equal(calls, 2);
  assert.ok(results.every((r) => r === 500));
  assert.deepEqual(progress, [[100, 150], [150, 150]]);
  const again = await sampleElevations(points, { cache, fetchFn, delayMs: 0, sleepFn: async () => {} });
  assert.equal(calls, 2, 'le cache évite tout nouvel appel');
  assert.ok(again.every((r) => r === 500));
});

await testAsync('sampleElevations : repli sur open-elevation si Open-Meteo échoue', async () => {
  const points = [
    { lat: 45, lon: 6 },
    { lat: 45.001, lon: 6.001 },
  ];
  const urls = [];
  const fetchFn = async (url) => {
    urls.push(url);
    if (url.includes('open-meteo')) return { ok: false, status: 503 };
    const locs = url.split('locations=')[1].split('|');
    return { ok: true, status: 200, json: async () => ({ results: locs.map(() => ({ elevation: 777 })) }) };
  };
  const results = await sampleElevations(points, { fetchFn, delayMs: 0, sleepFn: async () => {}, maxRetries: 0 });
  assert.deepEqual(results, [777, 777]);
  assert.equal(urls.length, 2);
  assert.ok(urls[1].includes('open-elevation'));
});

await testAsync('sampleElevations : repli immédiat sur 429', async () => {
  let calls = 0;
  const fetchFn = async (url) => {
    calls++;
    if (calls === 1) return { ok: false, status: 429 };
    const locs = url.split('locations=')[1].split('|');
    return { ok: true, status: 200, json: async () => ({ results: locs.map(() => ({ elevation: 100 })) }) };
  };
  const results = await sampleElevations([{ lat: 45, lon: 6 }], {
    fetchFn,
    delayMs: 0,
    sleepFn: async () => {},
    maxRetries: 1,
  });
  assert.deepEqual(results, [100]);
  assert.equal(calls, 2, 'Open-Meteo 429 puis open-elevation succès');
});

await testAsync('sampleElevations : backoff entre les rounds puis succès', async () => {
  let calls = 0;
  let sleeps = 0;
  const fetchFn = async (url) => {
    calls++;
    if (calls <= 2) return { ok: false, status: 503 };
    const lats = url.split('latitude=')[1].split('&')[0].split(',');
    return { ok: true, status: 200, json: async () => ({ elevation: lats.map(() => 5) }) };
  };
  const results = await sampleElevations([{ lat: 45, lon: 6 }], {
    fetchFn,
    delayMs: 0,
    sleepFn: async () => {
      sleeps++;
    },
    maxRetries: 1,
  });
  assert.deepEqual(results, [5]);
  assert.equal(calls, 3, '2 fournisseurs en échec puis succès au round suivant');
  assert.equal(sleeps, 1, 'une pause entre les rounds');
});

await testAsync("sampleElevations : erreur explicite si tous les services échouent", async () => {
  const fetchFn = async () => ({ ok: false, status: 503 });
  await assert.rejects(
    () => sampleElevations([{ lat: 45, lon: 6 }], { fetchFn, delayMs: 0, sleepFn: async () => {}, maxRetries: 0 }),
    (e) => /altitude injoignable/.test(e.message) && /conservés/.test(e.message)
  );
});

test('interpolateElevations comble les trous', () => {
  const way = {
    tags: { highway: 'path' },
    geometry: [
      { lat: 0, lon: 0 },
      { lat: 0, lon: 0.001 },
      { lat: 0, lon: 0.002 },
      { lat: 0, lon: 0.003 },
    ],
  };
  const g = buildGraph([way]);
  g.nodes[0].ele = 100;
  g.nodes[3].ele = 400;
  interpolateElevations(g, [way]);
  approx(g.nodes[1].ele, 200, 1e-9, 'nœud 1');
  approx(g.nodes[2].ele, 300, 1e-9, 'nœud 2');
});

console.log('--- elevation terrarium ---');
test('decodeTerrarium convertit RGB en altitude', () => {
  assert.equal(decodeTerrarium(128, 0, 0), 0);
  assert.equal(decodeTerrarium(129, 103, 0), 359);
  approx(decodeTerrarium(129, 104, 164), 360.64, 0.01, 'pixel réel validé sur tuile AWS');
});

test('lonLatToGlobalPixel : calculs validés sur la tuile réelle', () => {
  const g0 = lonLatToGlobalPixel(0, 0, 0);
  approx(g0.x, 128, 1e-9, 'z0 x');
  approx(g0.y, 128, 1e-9, 'z0 y');
  const g = lonLatToGlobalPixel(45.6312, 6.447, 13);
  approx(g.x, 4242 * 256 + 180, 1, 'z13 x (tuile 4242, pixel 180)');
  approx(g.y, 2926 * 256 + 113, 1, 'z13 y (tuile 2926, pixel 113)');
});

function fakeTile(width, height, eleFn) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const v = eleFn(x, y) + 32768;
      const r = Math.floor(v / 256);
      const rem = v - r * 256;
      const g = Math.floor(rem);
      const b = Math.round((rem - g) * 256);
      const i = (y * width + x) * 4;
      data[i] = r;
      data[i + 1] = g;
      data[i + 2] = b;
      data[i + 3] = 255;
    }
  }
  return { data, width, height };
}

test('sampleTileBilinear : interpolation et clamping', () => {
  const tile = fakeTile(2, 2, (x, y) => 100 * (y * 2 + x));
  assert.equal(sampleTileBilinear(tile, 0, 0), 0);
  assert.equal(sampleTileBilinear(tile, 1, 1), 300);
  approx(sampleTileBilinear(tile, 0.5, 0.5), 150, 1e-6, 'centre = moyenne des 4 pixels');
  approx(sampleTileBilinear(tile, 0.5, 0), 50, 1e-6, 'milieu du bord haut');
  assert.equal(sampleTileBilinear(tile, 5, 5), 300, 'clamp hors tuile');
  assert.equal(sampleTileBilinear(tile, -3, -3), 0, 'clamp coordonnées négatives');
});

await testAsync('sampleElevationsTerrarium : regroupement par tuile et échantillonnage', async () => {
  const calls = [];
  const loadTile = async (url) => {
    calls.push(url);
    return fakeTile(256, 256, () => 500);
  };
  const points = [
    { lat: 45.6312, lon: 6.447 },
    { lat: 45.6313, lon: 6.4471 },
    { lat: 46.5, lon: 7.5 },
  ];
  const progress = [];
  const results = await sampleElevationsTerrarium(points, {
    loadTile,
    sleepFn: async () => {},
    delayMs: 0,
    onProgress: (d, t) => progress.push([d, t]),
  });
  assert.deepEqual(results, [500, 500, 500]);
  assert.equal(calls.length, 2, 'une requête par tuile distincte');
  assert.ok(calls[0].includes('s3.amazonaws.com/elevation-tiles-prod/terrarium/13/'));
  assert.deepEqual(progress[progress.length - 1], [3, 3]);
});

await testAsync('sampleElevations : déduplique les points partageant une clé de cache', async () => {
  const urls = [];
  const fetchFn = async (url) => {
    urls.push(url);
    const lats = url.split('latitude=')[1].split('&')[0].split(',');
    return { ok: true, status: 200, json: async () => ({ elevation: lats.map(() => 7) }) };
  };
  const points = [
    { lat: 45.00001, lon: 6.00001 },
    { lat: 45.00002, lon: 6.00002 },
    { lat: 45.0001, lon: 6.0001 },
  ];
  const results = await sampleElevations(points, {
    fetchFn,
    delayMs: 0,
    sleepFn: async () => {},
    maxRetries: 0,
  });
  assert.deepEqual(results, [7, 7, 7]);
  assert.equal(urls.length, 1);
  assert.equal(
    urls[0].split('latitude=')[1].split('&')[0].split(',').length,
    2,
    '2 coordonnées uniques interrogées au lieu de 3'
  );
});

await testAsync('sampleElevations : repli Open-Meteo si les tuiles terrain échouent', async () => {
  const loadTile = async () => {
    throw new Error('panne S3');
  };
  const fetchFn = async (url) => {
    assert.ok(url.includes('open-meteo'));
    const lats = url.split('latitude=')[1].split('&')[0].split(',');
    return { ok: true, status: 200, json: async () => ({ elevation: lats.map(() => 42) }) };
  };
  const results = await sampleElevations([{ lat: 45, lon: 6 }], {
    loadTile,
    fetchFn,
    delayMs: 0,
    sleepFn: async () => {},
    maxRetries: 0,
  });
  assert.deepEqual(results, [42]);
});

await testAsync("sampleElevations : erreur agrégée si tout échoue", async () => {
  const loadTile = async () => {
    throw new Error('panne S3');
  };
  const fetchFn = async () => ({ ok: false, status: 503 });
  await assert.rejects(
    () =>
      sampleElevations([{ lat: 45, lon: 6 }], {
        loadTile,
        fetchFn,
        delayMs: 0,
        sleepFn: async () => {},
        maxRetries: 0,
      }),
    (e) =>
      /tuiles terrain/.test(e.message) &&
      /open-elevation HTTP 503/.test(e.message) &&
      /conservés/.test(e.message)
  );
});

console.log('--- loops ---');
function elevatedGrid() {
  const g = buildGraph(gridWays());
  for (const n of g.nodes) {
    n.ele = 500 + (n.lat - 45) * 10000 + (n.lon - 6) * 5000;
  }
  return g;
}

const LOOP_MODEL = { a: 0.2, b: 1.667, hrNormalized: false, refIF: 0.8, source: 'naismith' };

test('generateLoops : le retour permet les allers-retours routiers et pénalise les sentiers répétés', () => {
  const outEdges = new Set(['0-1']);
  approx(returnEdgeCost({ to: 1, dist: 100, hw: 'residential' }, 0, outEdges), 212.5, 1e-9, 'route répétée');
  approx(returnEdgeCost({ to: 1, dist: 100, hw: 'path' }, 0, outEdges), 500, 1e-9, 'sentier répété');
  approx(returnEdgeCost({ to: 2, dist: 100, hw: 'path' }, 1, outEdges), 100, 1e-9, 'nouvelle arête');
});

test('computeRepetitionRatio : segments uniques répétés, boucle simple et aller-retour pur', () => {
  const partial = new Map([
    ['a', { dist: 100, count: 1 }],
    ['b', { dist: 300, count: 2 }],
  ]);
  approx(computeRepetitionRatio(partial), 0.75, 1e-9, 'part des segments uniques répétés');
  const simple = new Map([['a', { dist: 100, count: 1 }]]);
  assert.equal(computeRepetitionRatio(simple), 0);
  const outAndBack = new Map([
    ['a', { dist: 100, count: 2 }],
    ['b', { dist: 300, count: 2 }],
  ]);
  assert.equal(computeRepetitionRatio(outAndBack), 1);
  assert.equal(computeRepetitionRatio(new Map()), 0);
});

test('generateLoops produit des boucles valides et déterministes', () => {
  const g = elevatedGrid();
  const startId = g.index.get(nodeKey(45.005, 6.005));
  const opts = {
    graph: g,
    startId,
    model: LOOP_MODEL,
    targetMinutes: 60,
    tolerance: 0.15,
    ascentRatio: 0.08,
    seed: 42,
    iterations: 200,
  };
  const loops = generateLoops(opts);
  assert.ok(loops.length >= 1, 'au moins une boucle trouvée');
  assert.ok(loops.length <= 4);
  for (const loop of loops) {
    assert.equal(loop.nodeIds[0], startId, 'la boucle part du départ');
    assert.equal(loop.nodeIds[loop.nodeIds.length - 1], startId, 'la boucle revient au départ');
    assert.equal(loop.coords.length, loop.nodeIds.length);
    assert.ok(loop.distanceKm > 0.5);
    assert.ok(loop.minutes > 0 && isFinite(loop.minutes));
    assert.ok(loop.ascentM >= 0);
    assert.ok(loop.repetitionRatio >= 0 && loop.repetitionRatio <= 1);
    assert.equal(typeof loop.inTolerance, 'boolean');
    assert.equal(typeof loop.repetitionExceeded, 'boolean');
  }
  const loops2 = generateLoops(opts);
  approx(loops2[0].distanceKm, loops[0].distanceKm, 1e-9, 'déterminisme (même seed)');
});

test('orientStartWithAscent : inverse la boucle si la montée est en deuxième partie', () => {
  const mkLoop = (elevations) => ({
    nodeIds: elevations.map((_, i) => i),
    coords: elevations.map((_, i) => [45 + i * 0.001, 6]),
    elevations,
    distanceKm: 5,
    ascentM: 400,
    minutes: 30,
    trailRatio: 1,
    edgeSet: new Set(['a-b']),
  });
  const climbingSecondHalf = mkLoop([100, 100, 100, 100, 100, 200, 300, 400, 500]);
  const reversed = orientStartWithAscent(climbingSecondHalf);
  assert.notEqual(reversed, climbingSecondHalf, 'nouvel objet si inversion');
  assert.equal(reversed.elevations[0], 500, 'la boucle inversée commence par la montée');
  assert.deepEqual(reversed.nodeIds, climbingSecondHalf.nodeIds.slice().reverse());
  assert.deepEqual(reversed.coords, climbingSecondHalf.coords.slice().reverse());
  assert.deepEqual(reversed.edgeSet, climbingSecondHalf.edgeSet, 'edgeSet inchangé');
  assert.equal(reversed.distanceKm, 5);
  const ascendingFirst = mkLoop([100, 200, 300, 400, 500, 500, 500, 500, 500]);
  assert.equal(orientStartWithAscent(ascendingFirst), ascendingFirst, 'déjà dans le bon sens : inchangée');
  const flat = mkLoop([100, 100, 100, 100, 100]);
  assert.equal(orientStartWithAscent(flat), flat, 'terrain plat : inchangée');
});

test('generateLoops : les boucles commencent par la montée', () => {
  const g = elevatedGrid();
  const startId = g.index.get(nodeKey(45.005, 6.005));
  const loops = generateLoops({
    graph: g,
    startId,
    model: LOOP_MODEL,
    targetMinutes: 60,
    seed: 42,
    iterations: 200,
  });
  assert.ok(loops.length >= 1);
  for (const loop of loops) {
    const mid = Math.floor(loop.elevations.length / 2);
    const first = elevationStats(loop.elevations.slice(0, mid + 1), 4).gain;
    const second = elevationStats(loop.elevations.slice(mid), 4).gain;
    assert.ok(first >= second, `D+ en première partie (${first} vs ${second})`);
    assert.equal(loop.nodeIds[0], startId, 'départ inchangé après orientation');
    assert.equal(loop.nodeIds[loop.nodeIds.length - 1], startId, 'retour au départ après orientation');
  }
});

test('loopToGpx génère un GPX valide', () => {
  const g = elevatedGrid();
  const startId = g.index.get(nodeKey(45.005, 6.005));
  const loops = generateLoops({
    graph: g,
    startId,
    model: LOOP_MODEL,
    targetMinutes: 60,
    seed: 7,
    iterations: 100,
  });
  assert.ok(loops.length >= 1);
  const gpx = loopToGpx(loops[0], 'Ma <boucle>');
  assert.ok(gpx.includes('<name>Ma &lt;boucle&gt;</name>'));
  assert.equal(gpx.match(/<trkpt /g).length, loops[0].coords.length);
  assert.ok(gpx.includes('<ele>'));
});

test('selectLoops : privilégie les boucles dans la tolérance', () => {
  const mk = (minutes, id) => ({
    minutes,
    distanceKm: 5,
    ascentM: 300,
    trailRatio: 0.8,
    edgeSet: new Set([id]),
    coords: [],
    elevations: [],
    nodeIds: [],
  });
  const candidates = [mk(47, 'a'), mk(55, 'b'), mk(62, 'c'), mk(32, 'd')];
  const picked = selectLoops(candidates, 60, 0.15, 4);
  assert.deepEqual(picked.map((p) => p.minutes).sort((x, y) => x - y), [55, 62], 'seules les boucles dans 51-69 min sont retenues');
  assert.ok(picked.every((p) => p.inTolerance));
});

test('selectLoops : paramètre de répétition de 0 à 100 %', () => {
  const mk = (repetitionRatio, minutes, id) => ({
    minutes,
    repetitionRatio,
    distanceKm: 5,
    ascentM: 300,
    trailRatio: 0.8,
    edgeSet: new Set([id]),
    coords: [],
    elevations: [],
    nodeIds: [],
  });
  const candidates = [mk(0, 75, 'a'), mk(0.18, 60, 'b'), mk(1, 60, 'c')];
  const ids = (loops) => loops.map((loop) => [...loop.edgeSet][0]);
  const strict = selectLoops(candidates, 60, 0.5, 4, null, 0);
  assert.deepEqual(ids(strict), ['a', 'b', 'c'], 'à 0 %, la répétition est fortement pénalisée');
  assert.deepEqual(strict.map((loop) => loop.repetitionExceeded), [false, true, true]);
  const standard = selectLoops(candidates, 60, 0.5, 4, null, 0.3);
  assert.deepEqual(ids(standard), ['b', 'a', 'c'], 'à 30 %, une répétition de 18 % reste compétitive');
  assert.deepEqual(standard.map((loop) => loop.repetitionExceeded), [false, false, true]);
  const unlimited = selectLoops(candidates, 60, 0.5, 4, null, 1);
  assert.deepEqual(ids(unlimited), ['b', 'c', 'a'], 'à 100 %, l’aller-retour pur est autorisé');
  assert.ok(unlimited.every((loop) => !loop.repetitionExceeded));
});

test('selectLoops : sans boucle dans la tolérance, retourne les plus proches', () => {
  const mk = (minutes, id) => ({
    minutes,
    distanceKm: 5,
    ascentM: 300,
    trailRatio: 0.8,
    edgeSet: new Set([id]),
    coords: [],
    elevations: [],
    nodeIds: [],
  });
  const candidates = [mk(32, 'a'), mk(47, 'b'), mk(50, 'c'), mk(80, 'd')];
  const picked = selectLoops(candidates, 60, 0.15, 4);
  assert.equal(picked.length, 4);
  assert.equal(picked[0].minutes, 50, 'la plus proche de la cible en premier');
  assert.ok(picked.every((p) => !p.inTolerance));
});

test('selectLoops : déduplique les boucles qui se recouvrent', () => {
  const mk = (minutes, edges) => ({
    minutes,
    distanceKm: 5,
    ascentM: 300,
    trailRatio: 0.8,
    edgeSet: new Set(edges),
    coords: [],
    elevations: [],
    nodeIds: [],
  });
  const shared = ['e1', 'e2', 'e3', 'e4', 'e5'];
  const candidates = [
    mk(58, shared),
    mk(59, [...shared, 'e6']), // recouvrement 5/6 > 0,6 -> écartée
    mk(57, ['f1', 'f2', 'f3']),
  ];
  const picked = selectLoops(candidates, 60, 0.15, 4);
  assert.equal(picked.length, 2, 'une seule des deux boucles quasi identiques');
});

test('selectLoops : contrainte de D+ maximal', () => {
  const mk = (minutes, ascentM, id) => ({
    minutes,
    distanceKm: 5,
    ascentM,
    trailRatio: 0.8,
    edgeSet: new Set([id]),
    coords: [],
    elevations: [],
    nodeIds: [],
  });
  const candidates = [mk(58, 150, 'a'), mk(59, 400, 'b'), mk(57, 900, 'c')];
  const picked = selectLoops(candidates, 60, 0.15, 4, { maxAscentM: 500 });
  assert.deepEqual(picked.map((p) => p.ascentM).sort((x, y) => x - y), [150, 400]);
  assert.ok(picked.every((p) => !p.constraintsRelaxed));
});

test('selectLoops : contrainte de part de sentier minimale', () => {
  const mk = (minutes, trailRatio, id) => ({
    minutes,
    distanceKm: 5,
    ascentM: 300,
    trailRatio,
    edgeSet: new Set([id]),
    coords: [],
    elevations: [],
    nodeIds: [],
  });
  const candidates = [mk(58, 0.9, 'a'), mk(59, 0.4, 'b'), mk(57, 0.7, 'c')];
  const picked = selectLoops(candidates, 60, 0.15, 4, { minTrailRatio: 0.6 });
  assert.deepEqual(picked.map((p) => p.trailRatio).sort((x, y) => x - y), [0.7, 0.9]);
});

test('selectLoops : contrainte d\'écart maximal à la durée cible', () => {
  const mk = (minutes, id) => ({
    minutes,
    distanceKm: 5,
    ascentM: 300,
    trailRatio: 0.8,
    edgeSet: new Set([id]),
    coords: [],
    elevations: [],
    nodeIds: [],
  });
  const candidates = [mk(58, 'a'), mk(75, 'b'), mk(40, 'c')];
  const picked = selectLoops(candidates, 60, 0.5, 4, { maxDurationDelta: 0.1 });
  assert.deepEqual(picked.map((p) => p.minutes), [58], 'seule la boucle à moins de 10 % de la cible');
});

test('selectLoops : contraintes impossibles, sélection assouplie et signalée', () => {
  const mk = (minutes, id) => ({
    minutes,
    distanceKm: 5,
    ascentM: 300,
    trailRatio: 0.8,
    edgeSet: new Set([id]),
    coords: [],
    elevations: [],
    nodeIds: [],
  });
  const candidates = [mk(58, 'a'), mk(59, 'b')];
  const picked = selectLoops(candidates, 60, 0.15, 4, { maxAscentM: 50 });
  assert.equal(picked.length, 2, 'repli sur les candidats sans contrainte');
  assert.ok(picked.every((p) => p.constraintsRelaxed), 'relâchement signalé');
  const none = selectLoops([], 60, 0.15, 4, { maxAscentM: 50 });
  assert.equal(none.length, 0, 'aucun candidat : tableau vide');
});

test('generateLoops : départ fragmenté, resnapé sur le réseau principal (régression)', () => {
  const ways = [
    { tags: { highway: 'path' }, geometry: [{ lat: 45.0004, lon: 6.0 }, { lat: 45.0004, lon: 6.0005 }] },
  ];
  const lats = [45.004, 45.005, 45.006, 45.007, 45.008, 45.009, 45.01];
  const lons = [6.004, 6.005, 6.006, 6.007, 6.008, 6.009, 6.01];
  for (const lat of lats) ways.push({ tags: { highway: 'path' }, geometry: lons.map((lon) => ({ lat, lon })) });
  for (const lon of lons) ways.push({ tags: { highway: 'path' }, geometry: lats.map((lat) => ({ lat, lon })) });
  const g = buildGraph(ways);
  for (const n of g.nodes) n.ele = 500 + (n.lat - 45) * 10000 + (n.lon - 6) * 5000;
  const naive = nearestNode(g, 45.0, 6.0);
  const snap = snapToNetwork(g, 45.0, 6.0, 700);
  assert.notEqual(snap.node.id, naive.node.id, 'le snap évite le fragment isolé');
  const loopsNaive = generateLoops({
    graph: g,
    startId: naive.node.id,
    model: LOOP_MODEL,
    targetMinutes: 60,
    seed: 42,
    iterations: 100,
  });
  assert.equal(loopsNaive.length, 0, 'depuis le fragment, aucune boucle (le bug initial)');
  const loops = generateLoops({
    graph: g,
    startId: snap.node.id,
    model: LOOP_MODEL,
    targetMinutes: 60,
    seed: 42,
    iterations: 200,
  });
  assert.ok(loops.length >= 1, 'depuis le réseau principal, des boucles sont trouvées');
});

console.log('--- loop profile ---');
test('computeLoopProfile : distances cumulées, D+/D− et pente max', () => {
  const d = haversine(45, 6, 45, 6.001);
  const loop = {
    coords: [
      [45, 6],
      [45, 6.001],
      [45, 6.002],
    ],
    elevations: [100, 110, 105],
  };
  const p = computeLoopProfile(loop);
  assert.ok(p);
  approx(p.totalKm, (2 * d) / 1000, 1e-9, 'distance totale');
  assert.equal(p.gainM, 10);
  assert.equal(p.lossM, 5);
  assert.equal(p.minEle, 100);
  assert.equal(p.maxEle, 110);
  assert.equal(p.slopes.length, 2);
  approx(p.slopes[0], (10 / d) * 100, 1e-6, 'pente segment 1');
  approx(p.slopes[1], (-5 / d) * 100, 1e-6, 'pente segment 2');
  approx(p.maxSlopePct, (10 / d) * 100, 1e-6, 'pente max');
});

test('computeLoopProfile : altitudes nulles comblées et boucles invalides', () => {
  const p = computeLoopProfile({
    coords: [
      [45, 6],
      [45, 6.001],
      [45, 6.002],
    ],
    elevations: [null, 100, null],
  });
  assert.ok(p);
  assert.deepEqual(
    p.points.map((x) => x.ele),
    [100, 100, 100]
  );
  assert.equal(p.gainM, 0);
  assert.equal(computeLoopProfile({ coords: [], elevations: [] }), null);
  assert.equal(computeLoopProfile({ coords: [[45, 6]], elevations: [100] }), null);
  assert.equal(
    computeLoopProfile({ coords: [[45, 6], [45, 6.001]], elevations: [null, null] }),
    null
  );
});

test('sampleLoopProfile : interpolation, pente courante et bornage', () => {
  const d = haversine(45, 6, 45, 6.001);
  const p = computeLoopProfile({
    coords: [
      [45, 6],
      [45, 6.001],
      [45, 6.002],
    ],
    elevations: [100, 110, 105],
  });
  const kmMid = d / 1000;
  const start = sampleLoopProfile(p, 0);
  assert.equal(start.km, 0);
  assert.equal(start.ele, 100);
  assert.equal(start.slopePct, 0);
  const mid = sampleLoopProfile(p, kmMid);
  approx(mid.ele, 110, 1e-9, 'altitude au point milieu');
  approx(mid.lon, 6.001, 1e-9, 'longitude milieu');
  const between = sampleLoopProfile(p, 1.5 * kmMid);
  approx(between.ele, 107.5, 1e-9, 'interpolation entre deux points');
  approx(between.lon, 6.0015, 1e-9, 'longitude interpolée');
  approx(between.slopePct, (-5 / d) * 100, 1e-6, 'pente du segment courant');
  const end = sampleLoopProfile(p, 999);
  approx(end.km, p.totalKm, 1e-12, 'borné à la fin');
  approx(end.ele, 105, 1e-9, 'altitude finale');
  const before = sampleLoopProfile(p, -5);
  assert.equal(before.km, 0);
  assert.equal(before.ele, 100);
});

test('slopeColor : seuils de pente', () => {
  assert.equal(slopeColor(-6), '#2b6cb0');
  assert.equal(slopeColor(-2), '#63b3ed');
  assert.equal(slopeColor(0), '#2f855a');
  assert.equal(slopeColor(2), '#d69e2e');
  assert.equal(slopeColor(5), '#dd6b20');
  assert.equal(slopeColor(10), '#c53030');
});

console.log(`\n${passed} tests réussis, ${failed} échoués`);
if (failed > 0) process.exit(1);
