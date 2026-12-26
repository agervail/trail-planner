import { parseGpx } from './gpx.js';
import { parseFit } from './fit.js';
import { computeActivityStats, SPORTS, findDuplicate } from './activity.js';
import { fitModel, expectedDistanceKm, medianAscentRatio } from './model.js';
import { buildGraph, snapToNetwork } from './graph.js';
import { fetchTrailWays } from './overpass.js';
import { sampleElevations, assignElevations, interpolateElevations, makeCache } from './elevation.js';
import { generateLoops, loopToGpx } from './loops.js';
import { makeZoneCache } from './zone-cache.js';
import { clamp, haversine, bearing } from './geo.js';

const LS_ACTIVITIES = 'tp_activities_v1';
const LS_SETTINGS = 'tp_settings_v1';
const LS_START = 'tp_start_v1';
const LS_CALIBRATION = 'tp_calibration_v1';
const LOOP_COLORS = ['#e6194b', '#3cb44b', '#4363d8', '#f58231'];
const zoneCache = makeZoneCache(localStorage);

const state = {
  activities: load(LS_ACTIVITIES, []),
  settings: load(LS_SETTINGS, { hrMax: null, lthr: null }),
  start: load(LS_START, null),
  sport: 'course',
  model: null,
  loops: [],
  map: null,
  startMarker: null,
  loopLayers: [],
};

function load(key, fallback) {
  try {
    const v = localStorage.getItem(key);
    return v ? JSON.parse(v) : fallback;
  } catch {
    return fallback;
  }
}

function save(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* stockage indisponible */
  }
}

function $(id) {
  return document.getElementById(id);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function setStatus(msg, isError = false) {
  const el = $('status');
  el.textContent = msg;
  el.classList.toggle('error', isError);
}

function fmtDuration(minutes) {
  const m = Math.round(minutes);
  const h = Math.floor(m / 60);
  const rest = m % 60;
  if (h === 0) return rest + ' min';
  return h + ' h ' + String(rest).padStart(2, '0');
}

function fmtDate(ts) {
  if (!ts) return '—';
  return new Date(ts).toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric' });
}

function fmtKm(km) {
  return km.toFixed(1).replace('.', ',') + ' km';
}

function initMap() {
  const osm = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
    maxZoom: 19,
  });
  const topo = L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', {
    attribution: '© <a href="https://opentopomap.org">OpenTopoMap</a> (CC-BY-SA)',
    maxZoom: 17,
  });
  state.map = L.map('map', { layers: [osm] });
  L.control.layers({ Plan: osm, Relief: topo }).addTo(state.map);
  if (state.start) state.map.setView([state.start.lat, state.start.lon], 13);
  else state.map.setView([46.5, 2.5], 6);
  state.map.on('click', (e) => setStart(e.latlng.lat, e.latlng.lng));
  if (state.start) placeStartMarker();
  updateStartLabel();
}

function placeStartMarker() {
  if (state.startMarker) state.startMarker.remove();
  state.startMarker = L.marker([state.start.lat, state.start.lon], { draggable: true })
    .addTo(state.map)
    .on('dragend', (e) => {
      const ll = e.target.getLatLng();
      setStart(ll.lat, ll.lng);
    });
}

function updateStartLabel() {
  $('start-label').textContent = state.start
    ? `Départ : ${state.start.lat.toFixed(5)}, ${state.start.lon.toFixed(5)} (cliquez ailleurs ou déplacez le marqueur pour changer)`
    : 'Cliquez sur la carte pour placer le départ.';
}

function setStart(lat, lon) {
  state.start = { lat, lon };
  save(LS_START, state.start);
  placeStartMarker();
  updateStartLabel();
}

function clearLoops() {
  state.loops = [];
  state.loopLayers.forEach((l) => l.remove());
  state.loopLayers = [];
  $('results-card').hidden = true;
  $('results').innerHTML = '';
}

function refit() {
  state.model = fitModel(state.activities, state.sport, state.settings);
  renderModelSummary();
  $('input-effort').disabled = !state.model.hrNormalized;
}

function renderModelSummary() {
  const m = state.model;
  const el = $('model-summary');
  const sportLabel = (SPORTS[state.sport] || SPORTS.autre).label;
  el.classList.toggle('naismith', m.source === 'naismith');
  const flatSpeed = m.a > 0 ? (1 / m.a).toFixed(1).replace('.', ',') : '—';
  const climbCost = m.b > 0 ? (m.b * 6).toFixed(0) : '—';
  $('calibration-peg').textContent =
    `Allure à plat ≈ ${flatSpeed} km/h · D+ ≈ ${climbCost} min/100 m`;
  const lines = [];
  lines.push(`<strong>Modèle « ${sportLabel} »</strong> : ` +
    (m.source === 'regression'
      ? `régression sur ${m.n} activité(s)${m.hrNormalized ? ' (durées normalisées FC)' : ''}.`
      : `Naismith par défaut (importuez ≥ 2 activités de ce sport pour calibrer).`));
  lines.push(`<div class="formula">temps (h) = ${m.a.toFixed(3)} × dist(km) + ${m.b.toFixed(3)} × D+(km)</div>`);
  lines.push('<ul>');
  lines.push(`<li>Allure à plat ≈ <strong>${flatSpeed} km/h</strong> ; coût du D+ ≈ <strong>${climbCost} min / 100 m</strong></li>`);
  if (m.r2 !== null) lines.push(`<li>R² = ${m.r2.toFixed(2)}</li>`);
  if (m.r2 !== null && m.r2 < 0.5) {
    lines.push('<li><span class="badge warn">modèle peu fiable</span> R² faible : activités trop disparates, importez des sorties plus comparables.</li>');
  }
  if (m.hrNormalized) {
    lines.push(`<li>FC seuil utilisée : <strong>${m.lthr} bpm</strong> (intensité de référence 0,80)</li>`);
  } else {
    lines.push('<li>Pas assez d\'activités avec FC : curseur d\'effort désactivé.</li>');
  }
  if (m.source === 'regression' && m.n < 3) {
    lines.push('<li><span class="badge warn">échantillon faible</span> prédictions fragiles, importez d\'autres sorties.</li>');
  }
  if (m.excludedIds.length) {
    lines.push(`<li><span class="badge warn">${m.excludedIds.length} activité(s) exclue(s)</span> (temps atypiques par rapport au modèle)</li>`);
  }
  lines.push('</ul>');
  el.innerHTML = lines.join('');
}

function renderActivities() {
  const el = $('activities');
  if (!state.activities.length) {
    el.innerHTML = '<p class="muted small">Aucune activité importée pour le moment.</p>';
    return;
  }
  const m = state.model;
  const rows = state.activities
    .slice()
    .sort((a, b) => (b.date || 0) - (a.date || 0))
    .map((a) => {
      const excluded = m && m.excludedIds.includes(a.id);
      const usable = m && m.usableIds.includes(a.id);
      const sportOptions = Object.entries(SPORTS)
        .map(([k, s]) => `<option value="${k}"${a.sport === k ? ' selected' : ''}>${s.label}</option>`)
        .join('');
      return `<tr data-id="${a.id}">
        <td>${a.name || a.fileName || '—'}<br><span class="muted small">${fmtDate(a.date)} · ${a.source}</span></td>
        <td><select class="sport-select">${sportOptions}</select></td>
        <td>${fmtKm(a.distanceKm)}<br><span class="muted small">D+ ${a.ascentM} m</span></td>
        <td>${fmtDuration(a.durationSec / 60)}</td>
        <td>${a.avgHr ? a.avgHr + ' / ' + (a.maxHr || '?') : '—'}</td>
        <td>${excluded ? '<span class="badge warn">exclue</span>' : usable ? '<span class="badge ok">utilisée</span>' : ''}
          <button class="del-btn" type="button" title="Supprimer">✕</button></td>
      </tr>`;
    })
    .join('');
  el.innerHTML = `<table class="activities">
    <thead><tr><th>Activité</th><th>Sport</th><th>Dist / D+</th><th>Durée</th><th>FC moy/max</th><th></th></tr></thead>
    <tbody>${rows}</tbody></table>`;
  el.querySelectorAll('tr[data-id]').forEach((tr) => {
    const id = tr.getAttribute('data-id');
    tr.querySelector('.sport-select').addEventListener('change', (e) => {
      const a = state.activities.find((x) => x.id === id);
      if (a) {
        a.sport = e.target.value;
        save(LS_ACTIVITIES, state.activities);
        refit();
        renderActivities();
      }
    });
    tr.querySelector('.del-btn').addEventListener('click', () => {
      state.activities = state.activities.filter((x) => x.id !== id);
      save(LS_ACTIVITIES, state.activities);
      refit();
      renderActivities();
    });
  });
}

async function onFiles(fileList) {
  const files = Array.from(fileList);
  if (!files.length) return;
  let ok = 0;
  const duplicates = [];
  for (const file of files) {
    try {
      setStatus(`Lecture de ${file.name}…`);
      const buffer = await file.arrayBuffer();
      const isFit = sniffFit(buffer);
      const parsed = isFit ? parseFit(buffer) : parseGpx(new TextDecoder().decode(buffer));
      const stats = computeActivityStats(parsed, isFit ? 'fit' : 'gpx');
      const candidate = {
        id: Date.now() + '-' + Math.random().toString(36).slice(2, 8),
        fileName: file.name,
        ...stats,
      };
      if (findDuplicate(state.activities, candidate)) {
        duplicates.push(file.name);
        continue;
      }
      state.activities.push(candidate);
      ok++;
    } catch (e) {
      setStatus(`Erreur sur ${file.name} : ${e.message}`, true);
    }
  }
  save(LS_ACTIVITIES, state.activities);
  refit();
  renderActivities();
  const parts = [];
  if (ok) parts.push(`${ok} activité(s) importée(s)`);
  if (duplicates.length) parts.push(`${duplicates.length} doublon(s) ignoré(s) : ${duplicates.join(', ')}`);
  if (parts.length) {
    setStatus(parts.join(' — ') + `. Modèle « ${(SPORTS[state.sport] || SPORTS.autre).label} » recalculé.`);
  }
}

function sniffFit(buffer) {
  if (buffer.byteLength < 12) return false;
  const view = new DataView(buffer);
  return (
    String.fromCharCode(view.getUint8(8), view.getUint8(9), view.getUint8(10), view.getUint8(11)) === '.FIT'
  );
}

function renderLoops() {
  const card = $('results-card');
  const el = $('results');
  if (!state.loops.length) {
    card.hidden = true;
    return;
  }
  const m = state.model;
  const effortIF = parseFloat($('input-effort').value);
  el.innerHTML = state.loops
    .map((loop, i) => {
      const color = LOOP_COLORS[i % LOOP_COLORS.length];
      const hr = m.hrNormalized ? Math.round(effortIF * m.lthr) + ' bpm estimés' : null;
      return `<div class="loop${loop.hidden ? ' loop-hidden' : ''}" style="border-left-color:${color}" data-idx="${i}">
        <div class="loop-head">
          <strong>Boucle ${i + 1}</strong>
          <span class="badge ${loop.inTolerance ? 'ok' : 'warn'}">${loop.inTolerance ? 'dans la cible' : 'proche de la cible'}</span>
        </div>
        <div class="loop-stats">
          ${fmtKm(loop.distanceKm)} · D+ ${loop.ascentM} m · <strong>${fmtDuration(loop.minutes)}</strong>
          ${hr ? ' · FC ' + hr : ''}<br>
          <span class="muted small">${Math.round(loop.trailRatio * 100)} % de sentier</span>
        </div>
        <div class="loop-actions">
          <button class="view-btn" type="button">Voir sur la carte</button>
          <button class="toggle-btn" type="button">${loop.hidden ? 'Afficher' : 'Masquer'}</button>
          <button class="gpx-btn" type="button">Exporter GPX</button>
        </div>
      </div>`;
    })
    .join('');
  card.hidden = false;
  el.querySelectorAll('.loop').forEach((div) => {
    const idx = parseInt(div.getAttribute('data-idx'), 10);
    div.querySelector('.view-btn').addEventListener('click', () => {
      const layer = state.loopLayers[idx];
      if (layer) {
        if (state.loops[idx].hidden) setLoopVisible(idx, true);
        state.map.fitBounds(layer.getBounds(), { padding: [30, 30] });
      }
    });
    div.querySelector('.toggle-btn').addEventListener('click', () => {
      setLoopVisible(idx, !!state.loops[idx].hidden);
    });
    div.querySelector('.gpx-btn').addEventListener('click', () => {
      const loop = state.loops[idx];
      const name = `Boucle ${idx + 1} - ${fmtKm(loop.distanceKm)} - D+ ${loop.ascentM}m`;
      download(name.replace(/[^\w\-]+/g, '_') + '.gpx', loopToGpx(loop, name));
    });
  });
}

function setLoopVisible(idx, visible) {
  const loop = state.loops[idx];
  const layer = state.loopLayers[idx];
  if (!loop || !layer) return;
  loop.hidden = !visible;
  if (visible) layer.addTo(state.map);
  else layer.remove();
  renderLoops();
}

function loopArrows(loop, color) {
  const coords = loop.coords;
  const totalM = loop.distanceKm * 1000;
  if (coords.length < 2 || !(totalM > 0)) return [];
  const count = clamp(Math.round(totalM / 400), 3, 12);
  const spacing = totalM / count;
  const markers = [];
  let acc = 0;
  let next = spacing / 2;
  for (let i = 1; i < coords.length; i++) {
    const [lat1, lon1] = coords[i - 1];
    const [lat2, lon2] = coords[i];
    const d = haversine(lat1, lon1, lat2, lon2);
    if (d <= 0) continue;
    while (next <= acc + d) {
      const t = (next - acc) / d;
      const b = bearing(lat1, lon1, lat2, lon2);
      markers.push(
        L.marker([lat1 + (lat2 - lat1) * t, lon1 + (lon2 - lon1) * t], {
          icon: L.divIcon({
            className: 'loop-arrow',
            html: `<span style="color:${color};transform:rotate(${b - 90}deg)">➤</span>`,
            iconSize: [18, 18],
            iconAnchor: [9, 9],
          }),
          interactive: false,
          keyboard: false,
          zIndexOffset: -100,
        })
      );
      next += spacing;
    }
    acc += d;
  }
  return markers;
}

function drawLoops() {
  state.loopLayers.forEach((l) => l.remove());
  state.loopLayers = state.loops.map((loop, i) => {
    const color = LOOP_COLORS[i % LOOP_COLORS.length];
    const group = L.featureGroup();
    L.polyline(loop.coords, { color, weight: 4, opacity: 0.85 }).addTo(group);
    loopArrows(loop, color).forEach((m) => m.addTo(group));
    if (!loop.hidden) group.addTo(state.map);
    return group;
  });
  const bounds = L.latLngBounds([]);
  state.loops.forEach((loop) => {
    if (!loop.hidden) loop.coords.forEach((c) => bounds.extend(c));
  });
  if (bounds.isValid()) state.map.fitBounds(bounds, { padding: [30, 30] });
}

function download(filename, text) {
  const blob = new Blob([text], { type: 'application/gpx+xml' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(a.href);
}

async function onGenerate() {
  const btn = $('btn-generate');
  if (!state.start) {
    setStatus("Placez d'abord un point de départ sur la carte.", true);
    return;
  }
  const targetMinutes = clamp(parseInt($('input-duration').value, 10) || 60, 10, 600);
  const tolerance = clamp((parseInt($('input-tolerance').value, 10) || 15) / 100, 0.05, 0.5);
  const effortIF = parseFloat($('input-effort').value);
  const includeRoads = $('input-roads').checked;
  const model = state.model;
  btn.disabled = true;
  try {
    const ascentRatio = medianAscentRatio(state.activities.filter((a) => a.sport === state.sport));
    const dExp = expectedDistanceKm(model, targetMinutes / 60, model.hrNormalized ? effortIF : null, ascentRatio);
    const baseRadius = clamp((dExp * 1000) / 2.2, 800, 8000);
    const radii = [...new Set([baseRadius, Math.min(baseRadius * 2, 8000), Math.min(baseRadius * 4, 8000)])];
    const cache = makeCache(localStorage);
    let bestLoops = [];
    let bestDelta = Infinity;
    for (let attempt = 0; attempt < radii.length; attempt++) {
      const radius = radii[attempt];
      if (attempt === 0) {
        setStatus(`Recherche des chemins dans un rayon de ${(radius / 1000).toFixed(1)} km (Overpass)…`);
      } else {
        setStatus(`Boucles trop éloignées de votre cible à ${(radii[attempt - 1] / 1000).toFixed(1)} km — élargissement à ${(radius / 1000).toFixed(1)} km…`);
      }
      await sleep(30);
      let waysKey = null;
      const ways = await fetchTrailWays(state.start.lat, state.start.lon, radius, includeRoads, {
        onStatus: (msg) => setStatus(msg),
        cache: zoneCache,
        onWays: (key) => {
          waysKey = key;
        },
      });
      let graph = waysKey ? zoneCache.getGraph(waysKey) : null;
      if (graph) {
        setStatus('Graphe des chemins récupéré depuis le cache…');
        await sleep(30);
      } else {
        graph = buildGraph(ways);
        if (waysKey) zoneCache.setGraph(waysKey, graph);
      }
      const snap = snapToNetwork(graph, state.start.lat, state.start.lon, 500);
      if (!snap || snap.distance > 800) {
        throw new Error('Aucun chemin dans un rayon de 800 m autour de ce point. Changez de départ ou augmentez la durée cible.');
      }
      if (snap.distance > 120) {
        setStatus(`Départ ajusté à ${Math.round(snap.distance)} m du clic pour rejoindre le réseau principal de chemins…`);
        await sleep(30);
      }
      setStatus(`Altitude : ${graph.nodes.length} points à échantillonner (mis en cache ensuite)…`);
      await sleep(30);
      const elevations = await sampleElevations(graph.nodes, {
        cache,
        onProgress: (done, total) => setStatus(`Altitude : ${done}/${total} points…`),
        onStatus: (msg) => setStatus(msg),
      });
      assignElevations(graph, elevations);
      interpolateElevations(graph, ways);
      setStatus('Calcul des boucles…');
      await sleep(30);
      const loops = generateLoops({
        graph,
        startId: snap.node.id,
        model,
        targetMinutes,
        tolerance,
        effortIF: model.hrNormalized ? effortIF : null,
        ascentRatio,
      });
      const delta = loops.length
        ? Math.min(...loops.map((l) => Math.abs(l.minutes - targetMinutes) / targetMinutes))
        : Infinity;
      if (delta < bestDelta) {
        bestDelta = delta;
        bestLoops = loops;
      }
      if (loops.length && delta <= tolerance) break;
    }
    state.loops = bestLoops;
    renderLoops();
    drawLoops();
    if (!bestLoops.length) {
      setStatus('Aucune boucle trouvée, même en élargissant la zone. Essayez une autre durée ou un autre départ, ou cochez « Autoriser les petites routes ».', true);
    } else if (bestDelta > tolerance) {
      setStatus(`${bestLoops.length} boucle(s) suggérée(s), mais aucune dans la tolérance de ${Math.round(tolerance * 100)} % — les durées restent indicatives.`, true);
    } else {
      setStatus(`${bestLoops.length} boucle(s) suggérée(s), dans votre cible de ${targetMinutes} min.`);
    }
  } catch (e) {
    setStatus(e.message || String(e), true);
  } finally {
    btn.disabled = false;
  }
}

function bindEvents() {
  const calDetails = $('calibration-details');
  calDetails.open = load(LS_CALIBRATION, { open: true }).open;
  calDetails.addEventListener('toggle', () => save(LS_CALIBRATION, { open: calDetails.open }));
  $('btn-generate').addEventListener('click', onGenerate);
  $('btn-geoloc').addEventListener('click', () => {
    if (!navigator.geolocation) {
      setStatus('Géolocalisation non disponible sur ce navigateur.', true);
      return;
    }
    setStatus('Recherche de votre position…');
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setStart(pos.coords.latitude, pos.coords.longitude);
        state.map.setView([state.start.lat, state.start.lon], 14);
        setStatus('');
      },
      (err) => setStatus('Géolocalisation refusée : ' + err.message, true),
      { enableHighAccuracy: true, timeout: 10000 }
    );
  });
  $('input-sport').addEventListener('change', (e) => {
    state.sport = e.target.value;
    refit();
    renderActivities();
    clearLoops();
  });
  $('input-files').addEventListener('change', (e) => {
    onFiles(e.target.files);
    e.target.value = '';
  });
  const drop = $('file-drop');
  drop.addEventListener('dragover', (e) => {
    e.preventDefault();
    drop.classList.add('dragover');
  });
  drop.addEventListener('dragleave', () => drop.classList.remove('dragover'));
  drop.addEventListener('drop', (e) => {
    e.preventDefault();
    drop.classList.remove('dragover');
    onFiles(e.dataTransfer.files);
  });
  $('btn-clear').addEventListener('click', () => {
    if (!state.activities.length) return;
    if (confirm('Supprimer toutes les activités importées et les réglages FC ?')) {
      state.activities = [];
      state.settings = { hrMax: null, lthr: null };
      save(LS_ACTIVITIES, state.activities);
      save(LS_SETTINGS, state.settings);
      $('input-hrmax').value = '';
      $('input-lthr').value = '';
      refit();
      renderActivities();
      setStatus('Activités effacées.');
    }
  });
  $('input-hrmax').addEventListener('change', (e) => {
    state.settings.hrMax = e.target.value ? parseInt(e.target.value, 10) : null;
    save(LS_SETTINGS, state.settings);
    refit();
    renderActivities();
  });
  $('input-lthr').addEventListener('change', (e) => {
    state.settings.lthr = e.target.value ? parseInt(e.target.value, 10) : null;
    save(LS_SETTINGS, state.settings);
    refit();
    renderActivities();
  });
}

function init() {
  initMap();
  bindEvents();
  if (state.settings.hrMax) $('input-hrmax').value = state.settings.hrMax;
  if (state.settings.lthr) $('input-lthr').value = state.settings.lthr;
  refit();
  renderActivities();
}

init();
