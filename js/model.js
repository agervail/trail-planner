import { clamp } from './geo.js';
import { SPORTS } from './activity.js';

export const REF_IF = 0.8;

export function estimateHrMax(activities) {
  const vals = activities.map((a) => a.maxHr).filter((v) => v > 0);
  return vals.length ? Math.max(...vals) : null;
}

export function estimateLthr(activities, settings = {}) {
  if (settings.lthr > 0) return settings.lthr;
  const hrMax = settings.hrMax > 0 ? settings.hrMax : estimateHrMax(activities);
  return hrMax ? Math.round(hrMax * 0.87) : 170;
}

export function medianAscentRatio(activities) {
  const ratios = activities
    .filter((a) => a.distanceKm > 0.5)
    .map((a) => a.ascentM / 1000 / a.distanceKm)
    .sort((x, y) => x - y);
  if (!ratios.length) return 0.08;
  return ratios[Math.floor(ratios.length / 2)];
}

function solveNNLS(pts) {
  let S11 = 1e-6;
  let S12 = 0;
  let S22 = 1e-6;
  let T1 = 0;
  let T2 = 0;
  for (const p of pts) {
    S11 += p.d * p.d;
    S12 += p.d * p.u;
    S22 += p.u * p.u;
    T1 += p.d * p.t;
    T2 += p.u * p.t;
  }
  const det = S11 * S22 - S12 * S12;
  let a = 0;
  let b = 0;
  if (det > 1e-12) {
    a = (T1 * S22 - T2 * S12) / det;
    b = (T2 * S11 - T1 * S12) / det;
  }
  if (!(a > 0)) {
    a = 0;
    b = S22 > 0 ? T2 / S22 : 0;
  }
  if (!(b > 0)) {
    b = 0;
    a = S11 > 0 ? T1 / S11 : 0;
  }
  if (!(a > 0) && !(b > 0)) {
    a = 0.15;
    b = 1.3;
  }
  return { a, b };
}

function fitOnce(pts) {
  const { a, b } = solveNNLS(pts);
  const residuals = pts.map((p) => p.t - (a * p.d + b * p.u));
  return { a, b, residuals };
}

function r2(pts, a, b) {
  const mean = pts.reduce((s, p) => s + p.t, 0) / pts.length;
  const ssTot = pts.reduce((s, p) => s + (p.t - mean) ** 2, 0);
  if (ssTot <= 1e-12) return null;
  const ssRes = pts.reduce((s, p) => s + (p.t - (a * p.d + b * p.u)) ** 2, 0);
  return 1 - ssRes / ssTot;
}

export function fitModel(activities, sport, settings = {}) {
  const preset = (SPORTS[sport] || SPORTS.autre).naismith;
  const usable = activities.filter(
    (a) => a.sport === sport && a.distanceKm >= 0.5 && a.durationSec >= 120
  );
  const base = {
    sport,
    lthr: estimateLthr(activities, settings),
    refIF: REF_IF,
    hrMax: settings.hrMax > 0 ? settings.hrMax : estimateHrMax(activities),
  };
  if (usable.length === 0) {
    return {
      ...base,
      source: 'naismith',
      a: preset.a,
      b: preset.b,
      n: 0,
      r2: null,
      hrNormalized: false,
      excludedIds: [],
      usableIds: [],
    };
  }
  if (usable.length === 1) {
    const activity = usable[0];
    const predictedHours = preset.a * activity.distanceKm + preset.b * (activity.ascentM / 1000);
    const scale = activity.durationSec / 3600 / predictedHours;
    return {
      ...base,
      source: 'single',
      a: preset.a * scale,
      b: preset.b * scale,
      n: 1,
      r2: null,
      hrNormalized: false,
      excludedIds: [],
      usableIds: [activity.id],
    };
  }

  const withHr = usable.filter((a) => a.avgHr > 0);
  const useHr = withHr.length >= 2;
  const fitSet = useHr ? withHr : usable;
  const lthr = base.lthr;
  let pts = fitSet.map((a) => {
    const t = a.durationSec / 3600;
    if (!useHr) return { d: a.distanceKm, u: a.ascentM / 1000, t, id: a.id };
    const intensity = clamp(a.avgHr / lthr, 0.5, 1.15);
    return {
      d: a.distanceKm,
      u: a.ascentM / 1000,
      t: (t * intensity) / REF_IF,
      id: a.id,
      intensity,
    };
  });

  const excludedIds = [];
  for (let pass = 0; pass < 2 && pts.length >= 4; pass++) {
    const fit = fitOnce(pts);
    const sorted = fit.residuals.slice().sort((x, y) => x - y);
    const median = sorted[Math.floor(sorted.length / 2)];
    const deviations = fit.residuals
      .map((r) => Math.abs(r - median))
      .sort((x, y) => x - y);
    const mad = deviations[Math.floor(deviations.length / 2)];
    const meanT = pts.reduce((s, p) => s + p.t, 0) / pts.length;
    const threshold = Math.max(3 * 1.4826 * mad, 0.05 * meanT);
    const kept = pts.filter((p, i) => Math.abs(fit.residuals[i] - median) <= threshold);
    if (kept.length >= 3 && kept.length < pts.length) {
      for (const p of pts) if (!kept.includes(p)) excludedIds.push(p.id);
      pts = kept;
    } else break;
  }
  const fit = fitOnce(pts);

  return {
    ...base,
    source: 'regression',
    a: fit.a,
    b: fit.b,
    n: pts.length,
    r2: r2(pts, fit.a, fit.b),
    hrNormalized: useHr,
    excludedIds,
    usableIds: pts.map((p) => p.id),
  };
}

export function predictMinutes(model, distanceKm, ascentM, effortIF = null) {
  let hours = model.a * distanceKm + model.b * (ascentM / 1000);
  if (model.hrNormalized && effortIF) hours *= model.refIF / effortIF;
  return hours * 60;
}

export function expectedDistanceKm(model, targetHours, effortIF = null, ascentRatio = 0.08) {
  let t = targetHours;
  if (model.hrNormalized && effortIF) t = (t * effortIF) / model.refIF;
  const denom = model.a + model.b * ascentRatio;
  return denom > 0 ? t / denom : targetHours * 5;
}
