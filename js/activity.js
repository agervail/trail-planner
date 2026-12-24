import { haversine } from './geo.js';
import { elevationStats, movingTimeSec, timeWeightedAvg } from './profile.js';

export const SPORTS = {
  course: { label: 'Course à pied / trail', naismith: { a: 0.1, b: 1.0 } },
  vtt: { label: 'VTT / vélo', naismith: { a: 0.0667, b: 1.0 } },
  rando: { label: 'Randonnée / marche', naismith: { a: 0.2, b: 1.667 } },
  autre: { label: 'Autre', naismith: { a: 0.15, b: 1.3 } },
};

const FIT_SPORT_MAP = { 1: 'course', 2: 'vtt', 21: 'vtt', 11: 'rando', 16: 'rando', 17: 'rando', 35: 'rando' };

export function detectSport(name, type, fitSport) {
  if (fitSport !== null && fitSport !== undefined && FIT_SPORT_MAP[fitSport]) {
    return FIT_SPORT_MAP[fitSport];
  }
  const text = ((type || '') + ' ' + (name || '')).toLowerCase();
  if (/(vtt|vélo|velo|cycling|cyclisme|bike)/.test(text)) return 'vtt';
  if (/(running|run\b|trail|course|jogging|footing)/.test(text)) return 'course';
  if (/(rand|hike|hiking|marche|walk|raquette)/.test(text)) return 'rando';
  return 'autre';
}

export function computeActivityStats(parsed, source) {
  const points = parsed.points || [];
  if (points.length < 2) throw new Error("Pas assez de points GPS dans le fichier");

  let gpsDistance = 0;
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    if (a.lat == null || b.lat == null) continue;
    gpsDistance += haversine(a.lat, a.lon, b.lat, b.lon);
  }

  const deviceValues = points.map((p) => p.distance).filter((v) => v != null);
  let distanceM = deviceValues.length ? Math.max(...deviceValues) : gpsDistance;
  if (!deviceValues.length && parsed.session && parsed.session.distance > 0) {
    distanceM = parsed.session.distance;
  }

  const eles = points.filter((p) => p.ele != null).map((p) => p.ele);
  let { gain, loss } = elevationStats(eles, 4);
  if (!eles.length && parsed.session) {
    gain = parsed.session.ascent || 0;
    loss = parsed.session.descent || 0;
  }

  const timed = points.filter((p) => p.time != null);
  const elapsedSec =
    timed.length >= 2 ? (timed[timed.length - 1].time - timed[0].time) / 1000 : null;
  let durationSec = movingTimeSec(points);
  if (durationSec <= 0 && parsed.session && parsed.session.timer > 0) {
    durationSec = parsed.session.timer;
  }
  if (durationSec <= 0 && elapsedSec > 0) durationSec = elapsedSec;

  const hrSamples = points
    .filter((p) => p.hr != null && p.time != null && p.hr > 0)
    .map((p) => ({ time: p.time, value: p.hr }));
  let avgHr = timeWeightedAvg(hrSamples);
  let maxHr = hrSamples.length ? Math.max(...hrSamples.map((s) => s.value)) : null;
  if (!avgHr && parsed.session && parsed.session.avgHr) avgHr = parsed.session.avgHr;
  if (!maxHr && parsed.session && parsed.session.maxHr) maxHr = parsed.session.maxHr;

  const date =
    timed.length > 0
      ? timed[0].time
      : (parsed.session && parsed.session.startTime) || parsed.created || null;

  return {
    name: parsed.name || null,
    sport: detectSport(parsed.name, parsed.type, parsed.session && parsed.session.sport),
    distanceKm: distanceM / 1000,
    ascentM: Math.round(gain),
    descentM: Math.round(loss),
    durationSec: Math.round(durationSec),
    elapsedSec: elapsedSec ? Math.round(elapsedSec) : null,
    avgHr: avgHr ? Math.round(avgHr) : null,
    maxHr: maxHr || null,
    date,
    source,
  };
}

export function findDuplicate(activities, candidate) {
  const dTol = Math.max(0.05, candidate.distanceKm * 0.02);
  return (
    activities.find((a) => {
      if (candidate.date != null && a.date != null) {
        if (Math.abs(a.date - candidate.date) > 120000) return false;
      } else if (candidate.name && a.name) {
        if (a.name !== candidate.name) return false;
      } else {
        return false;
      }
      if (Math.abs(a.distanceKm - candidate.distanceKm) > dTol) return false;
      return Math.abs(a.durationSec - candidate.durationSec) <= 30;
    }) || null
  );
}
