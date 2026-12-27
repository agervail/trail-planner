import { haversine, nodeKey } from './geo.js';

const SURFACE_FACTORS = {
  path: 1,
  footway: 1,
  track: 1,
  trail: 1,
  steps: 1.2,
  pedestrian: 1.1,
  service: 1.6,
  unclassified: 1.6,
  residential: 1.7,
  living_street: 1.5,
  tertiary: 2.2,
};

export function surfaceFactor(hw) {
  return SURFACE_FACTORS[hw] ?? 1.3;
}

export function isTrail(hw) {
  return surfaceFactor(hw) <= 1.2;
}

export function buildGraph(ways) {
  const index = new Map();
  const nodes = [];
  const adj = new Map();
  const getNode = (lat, lon) => {
    const key = nodeKey(lat, lon);
    let id = index.get(key);
    if (id === undefined) {
      id = nodes.length;
      index.set(key, id);
      nodes.push({ id, lat, lon, ele: null });
      adj.set(id, []);
    }
    return id;
  };
  ways.forEach((w, wi) => {
    const geom = w.geometry || [];
    const ids = geom.map((g) => getNode(g.lat, g.lon));
    const hw = (w.tags && w.tags.highway) || 'unknown';
    const oneway = w.tags && w.tags.oneway === 'yes';
    for (let i = 0; i < ids.length - 1; i++) {
      const a = ids[i];
      const b = ids[i + 1];
      if (a === b) continue;
      const d = haversine(nodes[a].lat, nodes[a].lon, nodes[b].lat, nodes[b].lon);
      if (d < 0.3) continue;
      adj.get(a).push({ to: b, dist: d, hw, way: wi });
      if (!oneway) adj.get(b).push({ to: a, dist: d, hw, way: wi });
    }
  });
  return { nodes, index, adj };
}

class MinHeap {
  constructor() {
    this.items = [];
  }
  get size() {
    return this.items.length;
  }
  push(id, cost) {
    const items = this.items;
    items.push({ id, cost });
    let i = items.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (items[parent].cost <= items[i].cost) break;
      [items[parent], items[i]] = [items[i], items[parent]];
      i = parent;
    }
  }
  pop() {
    const items = this.items;
    const top = items[0];
    const last = items.pop();
    if (items.length) {
      items[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let smallest = i;
        if (l < items.length && items[l].cost < items[smallest].cost) smallest = l;
        if (r < items.length && items[r].cost < items[smallest].cost) smallest = r;
        if (smallest === i) break;
        [items[smallest], items[i]] = [items[i], items[smallest]];
        i = smallest;
      }
    }
    return top;
  }
}

export function dijkstra(graph, startId, goalId, costFn) {
  if (startId === goalId) return { path: [startId], cost: 0 };
  const dist = new Map([[startId, 0]]);
  const prev = new Map();
  const visited = new Set();
  const heap = new MinHeap();
  heap.push(startId, 0);
  while (heap.size) {
    const { id, cost } = heap.pop();
    if (visited.has(id)) continue;
    visited.add(id);
    if (id === goalId) break;
    for (const e of graph.adj.get(id) || []) {
      if (visited.has(e.to)) continue;
      const c = cost + costFn(e, id);
      if (c < (dist.get(e.to) ?? Infinity)) {
        dist.set(e.to, c);
        prev.set(e.to, id);
        heap.push(e.to, c);
      }
    }
  }
  if (!visited.has(goalId)) return null;
  const path = [goalId];
  let cur = goalId;
  while (cur !== startId) {
    cur = prev.get(cur);
    if (cur === undefined) return null;
    path.unshift(cur);
  }
  return { path, cost: dist.get(goalId) };
}

export function nearestNode(graph, lat, lon) {
  let best = null;
  let bestDist = Infinity;
  for (const n of graph.nodes) {
    const d = haversine(lat, lon, n.lat, n.lon);
    if (d < bestDist) {
      bestDist = d;
      best = n;
    }
  }
  return best ? { node: best, distance: bestDist } : null;
}

export function networkComponents(graph) {
  const compOf = new Map();
  const comps = [];
  for (const n of graph.nodes) {
    if (compOf.has(n.id)) continue;
    const idx = comps.length;
    const comp = { size: 0, lengthM: 0, nodes: [] };
    const stack = [n.id];
    compOf.set(n.id, idx);
    while (stack.length) {
      const id = stack.pop();
      comp.size++;
      comp.nodes.push(id);
      for (const e of graph.adj.get(id) || []) {
        comp.lengthM += e.dist / 2;
        if (!compOf.has(e.to)) {
          compOf.set(e.to, idx);
          stack.push(e.to);
        }
      }
    }
    comps.push(comp);
  }
  const infoOf = new Map();
  for (const [id, idx] of compOf) infoOf.set(id, comps[idx]);
  return infoOf;
}

export function snapToNetwork(graph, lat, lon, maxDist = 500) {
  if (!graph.nodes.length) return null;
  const infoOf = networkComponents(graph);
  let best = null;
  let nearest = null;
  for (const n of graph.nodes) {
    const d = haversine(lat, lon, n.lat, n.lon);
    if (!nearest || d < nearest.distance) nearest = { node: n, distance: d };
    if (d > maxDist) continue;
    const info = infoOf.get(n.id);
    const score = info.lengthM - 2 * d;
    if (!best || score > best.score) {
      best = { node: n, distance: d, componentSize: info.size, componentLengthM: info.lengthM, score };
    }
  }
  if (best) {
    return {
      node: best.node,
      distance: best.distance,
      componentSize: best.componentSize,
      componentLengthM: best.componentLengthM,
    };
  }
  const info = infoOf.get(nearest.node.id);
  return {
    node: nearest.node,
    distance: nearest.distance,
    componentSize: info.size,
    componentLengthM: info.lengthM,
  };
}
