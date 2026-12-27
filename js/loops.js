import { haversine, bearing, angleDiff, mulberry32 } from './geo.js';
import { dijkstra, surfaceFactor, isTrail } from './graph.js';
import { elevationStats } from './profile.js';
import { predictMinutes, expectedDistanceKm } from './model.js';

function edgeKey(a, b) {
  return a < b ? a + '-' + b : b + '-' + a;
}

export function returnEdgeCost(edge, from, outEdges) {
  const repeated = outEdges.has(edgeKey(from, edge.to));
  const repeatPenalty = repeated ? (isTrail(edge.hw) ? 5 : 1.25) : 1;
  return edge.dist * surfaceFactor(edge.hw) * repeatPenalty;
}

export function computeRepetitionRatio(edgeUses) {
  let uniqueM = 0;
  let repeatedM = 0;
  for (const edge of edgeUses.values()) {
    uniqueM += edge.dist;
    if (edge.count > 1) repeatedM += edge.dist;
  }
  return uniqueM > 0 ? repeatedM / uniqueM : 0;
}

function attemptLoop(graph, startId, dTargetKm, rng, model, effortIF, distFromStart) {
  const nodes = graph.nodes;
  const targetDist = dTargetKm * (0.75 + rng() * 0.6);
  const turnFrac = 0.35 + rng() * 0.2;
  const goalOut = targetDist * 1000 * turnFrac;
  const outPath = [startId];
  const outEdges = new Set();
  const visited = new Set([startId]);
  let cur = startId;
  let dist = 0;
  let heading = null;

  for (let step = 0; step < 800 && dist < goalOut; step++) {
    const edges = (graph.adj.get(cur) || []).filter(
      (e) => !visited.has(e.to) && e.to !== startId
    );
    if (!edges.length) break;
    const weights = edges.map((e) => {
      let w = 1 / surfaceFactor(e.hw);
      if (heading !== null) {
        const b = bearing(nodes[cur].lat, nodes[cur].lon, nodes[e.to].lat, nodes[e.to].lon);
        const diff = angleDiff(b, heading);
        w *= diff < 60 ? 2 : diff > 120 ? 0.25 : 1;
      }
      w *= distFromStart[e.to] > distFromStart[cur] ? 1.6 : 0.7;
      return w * (0.3 + rng());
    });
    const sum = weights.reduce((s, w) => s + w, 0);
    let r = rng() * sum;
    let chosen = edges[edges.length - 1];
    for (let i = 0; i < edges.length; i++) {
      r -= weights[i];
      if (r <= 0) {
        chosen = edges[i];
        break;
      }
    }
    outEdges.add(edgeKey(cur, chosen.to));
    visited.add(chosen.to);
    heading = bearing(nodes[cur].lat, nodes[cur].lon, nodes[chosen.to].lat, nodes[chosen.to].lon);
    dist += chosen.dist;
    cur = chosen.to;
    outPath.push(cur);
  }
  if (dist < goalOut * 0.25) return null;

  const ret = dijkstra(graph, cur, startId, (e, from) => returnEdgeCost(e, from, outEdges));
  if (!ret || ret.path.length < 2) return null;

  const full = outPath.concat(ret.path.slice(1));
  const coords = [];
  const elevations = [];
  const edgeSet = new Set();
  const edgeUses = new Map();
  let totalM = 0;
  let trailM = 0;
  for (let i = 0; i < full.length; i++) {
    const n = nodes[full[i]];
    coords.push([n.lat, n.lon]);
    elevations.push(n.ele);
    if (i > 0) {
      const p = nodes[full[i - 1]];
      const d = haversine(p.lat, p.lon, n.lat, n.lon);
      totalM += d;
      const key = edgeKey(full[i - 1], full[i]);
      edgeSet.add(key);
      const use = edgeUses.get(key) || { dist: d, count: 0 };
      use.count++;
      edgeUses.set(key, use);
      const ew = (graph.adj.get(full[i - 1]) || []).find((e) => e.to === full[i]);
      if (ew && isTrail(ew.hw)) trailM += d;
    }
  }
  const distanceKm = totalM / 1000;
  if (distanceKm < dTargetKm * 0.25 || distanceKm > dTargetKm * 2.4) return null;

  const knownEles = elevations.filter((e) => e != null);
  if (knownEles.length < elevations.length * 0.5) return null;
  const filled = elevations.map((e) => (e != null ? e : knownEles[0]));
  const { gain } = elevationStats(filled, 4);
  const minutes = predictMinutes(model, distanceKm, gain, effortIF);
  if (!isFinite(minutes) || minutes <= 0) return null;

  return orientStartWithAscent({
    nodeIds: full,
    coords,
    elevations: filled,
    distanceKm,
    ascentM: Math.round(gain),
    minutes,
    trailRatio: totalM > 0 ? trailM / totalM : 0,
    repetitionRatio: computeRepetitionRatio(edgeUses),
    edgeSet,
  });
}

export function orientStartWithAscent(loop) {
  const eles = loop.elevations;
  if (!eles || eles.length < 3) return loop;
  const mid = Math.floor(eles.length / 2);
  const firstGain = elevationStats(eles.slice(0, mid + 1), 4).gain;
  const secondGain = elevationStats(eles.slice(mid), 4).gain;
  if (secondGain > firstGain) {
    return {
      ...loop,
      nodeIds: loop.nodeIds.slice().reverse(),
      coords: loop.coords.slice().reverse(),
      elevations: eles.slice().reverse(),
    };
  }
  return loop;
}

export function selectLoops(
  candidates,
  targetMinutes,
  tolerance,
  maxLoops = 4,
  constraints = null,
  maxRepetitionRatio = 0.3
) {
  const delta = (c) => Math.abs(c.minutes - targetMinutes) / targetMinutes;
  const repetitionLimit = Math.max(0, Math.min(1, maxRepetitionRatio));
  const score = (c) => {
    const excess = Math.max(0, (c.repetitionRatio || 0) - repetitionLimit);
    const repetitionPenalty = excess > 0 && repetitionLimit < 1 ? 2 + (2 * excess) / (1 - repetitionLimit) : 0;
    return (
      3 * (1 - Math.min(delta(c), 1)) +
      0.5 * (c.trailRatio || 0) +
      0.3 * Math.min((c.ascentM || 0) / 400, 1) -
      repetitionPenalty
    );
  };
  const passes = (c) => {
    if (!constraints) return true;
    if (constraints.maxAscentM != null && (c.ascentM || 0) > constraints.maxAscentM) return false;
    if (constraints.minTrailRatio != null && (c.trailRatio || 0) < constraints.minTrailRatio) return false;
    if (constraints.maxDurationDelta != null && delta(c) > constraints.maxDurationDelta) return false;
    return true;
  };
  const filtered = candidates.filter(passes);
  const relaxed = !!constraints && filtered.length === 0 && candidates.length > 0;
  const pool0 = relaxed ? candidates : filtered;
  const inTol = pool0.filter((c) => delta(c) <= tolerance);
  const pool = (inTol.length ? inTol : pool0).slice().sort((a, b) => score(b) - score(a));
  const picked = [];
  for (const c of pool) {
    if (picked.length >= maxLoops) break;
    const overlap = (p) => {
      const a = c.edgeSet || new Set();
      const b = p.edgeSet || new Set();
      if (!a.size || !b.size) return 0;
      let shared = 0;
      for (const k of a) if (b.has(k)) shared++;
      return shared / Math.min(a.size, b.size);
    };
    if (picked.every((p) => overlap(p) < 0.6)) picked.push(c);
  }
  return picked.map((c) => ({
    ...c,
    inTolerance: delta(c) <= tolerance,
    repetitionExceeded: (c.repetitionRatio || 0) > repetitionLimit,
    constraintsRelaxed: relaxed,
  }));
}

export function generateLoops(options) {
  const {
    graph,
    startId,
    model,
    targetMinutes,
    tolerance = 0.15,
    effortIF = null,
    ascentRatio = 0.08,
    seed = null,
    iterations = 160,
    maxLoops = 4,
    constraints = null,
    maxRepetitionRatio = 0.3,
  } = options;
  const rng = mulberry32(seed === null ? Math.floor(Math.random() * 2 ** 31) : seed);
  const dTarget = expectedDistanceKm(model, targetMinutes / 60, effortIF, ascentRatio);
  const distFromStart = new Float64Array(graph.nodes.length);
  const startNode = graph.nodes[startId];
  for (const n of graph.nodes) {
    distFromStart[n.id] = haversine(startNode.lat, startNode.lon, n.lat, n.lon);
  }
  const candidates = [];
  for (let i = 0; i < iterations; i++) {
    const c = attemptLoop(graph, startId, dTarget, rng, model, effortIF, distFromStart);
    if (c) candidates.push(c);
  }
  return selectLoops(candidates, targetMinutes, tolerance, maxLoops, constraints, maxRepetitionRatio);
}

export function loopToGpx(loop, name) {
  const escape = (s) =>
    String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const pts = loop.coords
    .map((c, i) => {
      const ele =
        loop.elevations[i] != null
          ? '\n        <ele>' + loop.elevations[i].toFixed(1) + '</ele>'
          : '';
      return (
        '      <trkpt lat="' + c[0].toFixed(6) + '" lon="' + c[1].toFixed(6) + '">' + ele + '\n      </trkpt>'
      );
    })
    .join('\n');
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<gpx version="1.1" creator="trail-planner" xmlns="http://www.topografix.com/GPX/1/1">\n' +
    '  <trk>\n    <name>' + escape(name) + '</name>\n    <trkseg>\n' +
    pts +
    '\n    </trkseg>\n  </trk>\n</gpx>\n'
  );
}
