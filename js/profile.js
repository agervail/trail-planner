import { haversine } from './geo.js';

export function elevationStats(eles, threshold = 4) {
  if (!eles || eles.length < 2) return { gain: 0, loss: 0 };
  let gain = 0;
  let loss = 0;
  let base = eles[0];
  let peak = eles[0];
  let state = 0;
  for (let i = 1; i < eles.length; i++) {
    const e = eles[i];
    if (state >= 0) {
      if (e > peak) {
        peak = e;
        state = 1;
      } else if (peak - e >= threshold) {
        if (state === 1) gain += peak - base;
        base = peak;
        peak = e;
        state = -1;
      }
    } else {
      if (e < peak) {
        peak = e;
      } else if (e - peak >= threshold) {
        loss += base - peak;
        base = peak;
        peak = e;
        state = 1;
      }
    }
  }
  if (state === 1) gain += peak - base;
  else if (state === -1) loss += base - peak;
  return { gain, loss };
}

export function movingTimeSec(points, minSpeed = 0.3, maxGap = 30) {
  const timed = points.filter((p) => p.time != null && p.lat != null && p.lon != null);
  let total = 0;
  for (let i = 0; i < timed.length - 1; i++) {
    const dt = (timed[i + 1].time - timed[i].time) / 1000;
    if (dt <= 0) continue;
    const d = haversine(timed[i].lat, timed[i].lon, timed[i + 1].lat, timed[i + 1].lon);
    if (d / dt >= minSpeed) total += Math.min(dt, maxGap);
  }
  return total;
}

export function timeWeightedAvg(samples, maxWeight = 30) {
  if (!samples.length) return null;
  let sum = 0;
  let weight = 0;
  for (let i = 0; i < samples.length; i++) {
    let w;
    if (i < samples.length - 1) w = (samples[i + 1].time - samples[i].time) / 1000;
    else w = i > 0 ? (samples[i].time - samples[i - 1].time) / 1000 : 1;
    w = Math.min(Math.max(w, 0.001), maxWeight);
    sum += samples[i].value * w;
    weight += w;
  }
  return weight > 0 ? sum / weight : null;
}
