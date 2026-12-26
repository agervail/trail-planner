import { haversine } from './geo.js';
import { elevationStats } from './profile.js';

export function computeLoopProfile(loop) {
  const coords = loop.coords || [];
  const eles = loop.elevations || [];
  if (coords.length < 2) return null;
  const points = [];
  let km = 0;
  for (let i = 0; i < coords.length; i++) {
    if (i > 0) {
      km += haversine(coords[i - 1][0], coords[i - 1][1], coords[i][0], coords[i][1]) / 1000;
    }
    const ele = eles[i];
    points.push({
      km,
      lat: coords[i][0],
      lon: coords[i][1],
      ele: ele != null && isFinite(ele) ? ele : null,
    });
  }
  const known = points.map((p) => p.ele).filter((e) => e != null);
  if (!known.length) return null;
  let lastKnown = known[0];
  for (const p of points) {
    if (p.ele == null) p.ele = lastKnown;
    else lastKnown = p.ele;
  }
  const flatEles = points.map((p) => p.ele);
  const { gain, loss } = elevationStats(flatEles, 4);
  const slopes = [];
  let maxSlopePct = 0;
  for (let i = 1; i < points.length; i++) {
    const dM = (points[i].km - points[i - 1].km) * 1000;
    const slope = dM >= 5 ? ((points[i].ele - points[i - 1].ele) / dM) * 100 : 0;
    slopes.push(slope);
    if (Math.abs(slope) > maxSlopePct) maxSlopePct = Math.abs(slope);
  }
  return {
    points,
    slopes,
    totalKm: km,
    gainM: Math.round(gain),
    lossM: Math.round(loss),
    minEle: Math.min(...flatEles),
    maxEle: Math.max(...flatEles),
    maxSlopePct,
  };
}

export function sampleLoopProfile(profile, km) {
  const pts = profile.points;
  if (!pts || !pts.length) return null;
  const target = Math.min(Math.max(km, 0), profile.totalKm);
  if (pts.length === 1 || target <= 0) {
    const p = pts[0];
    return { km: 0, lat: p.lat, lon: p.lon, ele: p.ele, slopePct: 0 };
  }
  if (target >= profile.totalKm) {
    const p = pts[pts.length - 1];
    return {
      km: profile.totalKm,
      lat: p.lat,
      lon: p.lon,
      ele: p.ele,
      slopePct: profile.slopes[profile.slopes.length - 1] || 0,
    };
  }
  let i = 1;
  while (i < pts.length - 1 && pts[i].km < target) i++;
  const a = pts[i - 1];
  const b = pts[i];
  const span = b.km - a.km;
  const t = span > 0 ? (target - a.km) / span : 0;
  return {
    km: target,
    lat: a.lat + (b.lat - a.lat) * t,
    lon: a.lon + (b.lon - a.lon) * t,
    ele: a.ele + (b.ele - a.ele) * t,
    slopePct: profile.slopes[i - 1] || 0,
  };
}

export function slopeColor(pct) {
  if (pct <= -4) return '#2b6cb0';
  if (pct <= -1.5) return '#63b3ed';
  if (pct < 1.5) return '#2f855a';
  if (pct < 4) return '#d69e2e';
  if (pct < 8) return '#dd6b20';
  return '#c53030';
}
