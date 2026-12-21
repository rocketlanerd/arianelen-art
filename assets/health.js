// Gesundheit: Daten von Fitbit / Pixel Watch über die Google Health API (Edge Function "google", Aktion "health").
// Kompakte Karten auf der Übersicht, ausführliche Auswertung (7 oder 30 Tage) im Reiter Gesundheit.
import { $, el, isoDay } from './util.js?v=20261221g';

let sb = null;
let data = null; // Antwort der Funktion
let error = null;
let loading = false;
let timer = null;
let span = Number(localStorage.getItem('health-span')) === 30 ? 30 : 7;

const STEP_GOAL = 10000;
const SLEEP_GOAL = 7 * 60;
const REFRESH_MS = 15 * 60_000;
const SVG = 'http://www.w3.org/2000/svg';

const fill = (node, ...kids) => node.replaceChildren(...kids.flat().filter((k) => k != null && k !== false));
const fmtInt = (n) => n == null ? '–' : Math.round(n).toLocaleString('de-CH');
const fmt1 = (n) => n == null ? '–' : n.toLocaleString('de-CH', { maximumFractionDigits: 1 });
const fmtDur = (min) => {
  if (min == null) return '–';
  const h = Math.floor(min / 60);
  const m = Math.round(min % 60);
  return h ? `${h} h ${String(m).padStart(2, '0')} min` : `${m} min`;
};
const fmtClock = (min) => {
  if (min == null) return '–';
  const m = ((Math.round(min) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
};
const fmtTime = (s) => s ? new Date(s).toLocaleTimeString('de-CH', { hour: '2-digit', minute: '2-digit' }) : '';
const fmtDay = (iso) => new Date(iso + 'T00:00').toLocaleDateString('de-CH', { day: 'numeric', month: 'short' });
const weekday = (iso) => new Date(iso + 'T00:00').toLocaleDateString('de-CH', { weekday: 'short' }).replace('.', '');
const avg = (xs) => { const v = xs.filter((x) => x != null); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };
const sum = (xs) => xs.filter((x) => x != null).reduce((a, b) => a + b, 0);

async function call(action, payload = {}) {
  const { data: d, error: e } = await sb.functions.invoke('google', { body: { action, ...payload } });
  if (e) {
    let msg = e.message;
    try { const j = await e.context.json(); msg = j.error || msg; } catch { /* keine JSON-Antwort */ }
    throw new Error(msg);
  }
  return d;
}

export function initHealth(client) {
  sb = client;
  $('health-refresh').addEventListener('click', () => loadHealth());
  for (const b of document.querySelectorAll('#health-span [data-span]')) {
    b.addEventListener('click', () => {
      span = Number(b.dataset.span);
      localStorage.setItem('health-span', String(span));
      loadHealth();
    });
  }
}

export async function loadHealth() {
  if (!sb) return;
  clearInterval(timer);
  timer = setInterval(loadHealth, REFRESH_MS);
  loading = true;
  render();
  try {
    data = await call('health', { today: isoDay(new Date()), days: span });
    // Datum der Nacht = Aufwachtag in lokaler Zeit (unabhängig vom Format der API)
    for (const n of data.sleep ?? []) if (n.end) n.date = isoDay(new Date(n.end));
    error = data.errors?.length ? data.errors.join(' ') : null;
  } catch (e) {
    error = e.message;
  }
  loading = false;
  render();
}

export function clearHealth() {
  clearInterval(timer);
  data = null; error = null;
}

// ---------- Auswertung ----------

// Die Hauptnacht eines Tages: längster Schlaf, der an dem Tag endet
function mainNights() {
  const m = new Map();
  for (const s of data?.sleep ?? []) {
    const best = m.get(s.date);
    if (!best || s.asleep_min > best.asleep_min) m.set(s.date, s);
  }
  return m;
}
function lastNight() {
  const nights = mainNights();
  const today = nights.get(isoDay(new Date()));
  return today || [...nights.values()].sort((a, b) => String(b.end).localeCompare(String(a.end)))[0] || null;
}
function sleepByDate() {
  const m = new Map();
  for (const s of data?.sleep ?? []) m.set(s.date, (m.get(s.date) ?? 0) + s.asleep_min);
  return m;
}
// Uhrzeit in Minuten; Zeiten vor 12 Uhr zählen beim Einschlafen als "nach Mitternacht"
const clockMin = (iso, late = false) => {
  const d = new Date(iso);
  const m = d.getHours() * 60 + d.getMinutes();
  return late && m < 12 * 60 ? m + 1440 : m;
};

// ---------- Diagramme ----------

function bars(items, { goal, cls, label, dense }) {
  const top = Math.max(goal ?? 0, ...items.map((i) => i.value ?? 0), 1);
  const today = isoDay(new Date());
  const box = el('div', { class: 'bars ' + cls + (dense ? ' dense' : ''), role: 'img', 'aria-label': label },
    items.map((i, n) => {
      const bar = el('span', { class: 'bar' + (goal && i.value >= goal ? ' hit' : '') });
      bar.style.height = `${Math.round(((i.value ?? 0) / top) * 100)}%`;
      const d = new Date(i.date + 'T00:00');
      const tick = i.date === today ? 'heute'
        : !dense ? weekday(i.date)
          : d.getDay() === 1 ? String(d.getDate()) : '';
      return el('div', { class: 'col' + (i.date === today ? ' is-today' : ''), title: `${weekday(i.date)}, ${fmtDay(i.date)}: ${i.text}` },
        el('span', { class: 'val' }, dense ? '' : (i.short ?? '')),
        el('div', { class: 'track' }, bar),
        el('small', {}, tick));
    }));
  box.style.gridTemplateColumns = `repeat(${items.length}, minmax(0, 1fr))`;
  return box;
}

// Liniendiagramm (SVG) mit tiefstem und höchstem Wert
function spark(points, { label, unit = '', digits = 0 }) {
  const pts = points.filter((p) => p.value != null && p.date);
  if (pts.length < 2) return null;
  const w = 300, h = 70, pad = 6;
  const vals = pts.map((p) => p.value);
  const lo = Math.min(...vals), hi = Math.max(...vals);
  const range = hi - lo || 1;
  const t0 = Date.parse(pts[0].date), t1 = Date.parse(pts.at(-1).date);
  const x = (p) => pad + ((Date.parse(p.date) - t0) / ((t1 - t0) || 1)) * (w - 2 * pad);
  const y = (v) => pad + (1 - (v - lo) / range) * (h - 2 * pad);
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
  svg.setAttribute('class', 'spark');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', label);
  const line = document.createElementNS(SVG, 'polyline');
  line.setAttribute('points', pts.map((p) => `${x(p).toFixed(1)},${y(p.value).toFixed(1)}`).join(' '));
  svg.append(line);
  const last = pts.at(-1);
  const dot = document.createElementNS(SVG, 'circle');
  dot.setAttribute('cx', x(last).toFixed(1)); dot.setAttribute('cy', y(last.value).toFixed(1)); dot.setAttribute('r', '3.5');
  svg.append(dot);
  const f = (v) => v.toLocaleString('de-CH', { maximumFractionDigits: digits });
  return el('div', { class: 'spark-wrap' }, svg,
    el('div', { class: 'spark-range' }, el('small', {}, fmtDay(pts[0].date)),
      el('small', {}, `tief ${f(lo)}${unit} · hoch ${f(hi)}${unit}`), el('small', {}, fmtDay(last.date))));
}

function stageBar(parts) {
  const total = parts.reduce((a, [, , v]) => a + v, 0) || 1;
  return el('div', { class: 'stages' }, parts.map(([k, label, v]) => {
    const s = el('span', { class: 'st-' + k, title: `${label}: ${fmtDur(v)}` });
    s.style.flexGrow = String(v / total);
    return s;
  }));
}
const stageLegend = (parts) => el('div', { class: 'legend' }, parts.map(([k, label, v]) =>
  el('span', { class: 'st-' + k }, el('span', { class: 'dot' }), `${label} ${fmtDur(v)}`)));
const nightParts = (n) => [['deep', 'Tief', n.deep_min], ['light', 'Leicht', n.light_min], ['rem', 'REM', n.rem_min], ['awake', 'Wach', n.awake_min]]
  .filter(([, , v]) => v);

const stat = (value, label) => el('div', { class: 'hstat' }, el('b', {}, value), el('small', {}, label));

// ---------- Darstellung ----------

function connectPanel() {
  const btn = el('button', { class: 'btn', type: 'button' }, 'Fitbit-Daten freigeben');
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    try {
      const { url } = await call('auth-url', { health: true });
      sessionStorage.setItem('return-tab', 'health');
      location.href = url;
    } catch (e) {
      btn.disabled = false;
      error = e.message;
      render();
    }
  });
  return el('article', { class: 'panel accent-health' },
    el('p', {}, 'Verbinde das Google-Konto, mit dem deine Fitbit bzw. Pixel Watch verknüpft ist. Das Dashboard liest dann Schritte, Schlaf, Ruhepuls und Gewicht, nur lesend.'),
    el('small', { class: 'muted' }, 'Google fragt dich nach den Gesundheits-Berechtigungen. Mails und Kalender dieses Kontos bleiben wie bisher.'),
    el('div', {}, btn));
}

function render() {
  setTile();
  renderOverview();
  renderDetail();
}

function setTile() {
  const n = $('tile-health-n');
  const sub = $('tile-health-sub');
  if (!n || !sub) return; // Kachel gibt es nur, wenn sie im HTML steht
  if (!data?.connected) {
    n.textContent = '–';
    sub.textContent = loading ? 'Lädt …' : 'Noch nicht verbunden';
    return;
  }
  n.textContent = fmtInt(data.days?.at(-1)?.steps);
  const night = lastNight();
  sub.textContent = night ? `Schritte · Schlaf ${fmtDur(night.asleep_min)}` : 'Schritte heute';
}

// Kompakte Karten für die Übersicht
function renderOverview() {
  const box = $('overview-health');
  box.hidden = !data?.connected;
  if (!data?.connected) return;
  const today = data.days?.at(-1) ?? {};
  const pct = Math.min(100, Math.round(((today.steps ?? 0) / STEP_GOAL) * 100));
  const progress = el('span', { class: 'fill' });
  progress.style.width = pct + '%';
  const night = lastNight();
  const parts = night ? nightParts(night) : [];
  const rhr = data.resting_hr?.at(-1);

  fill($('overview-health-cards'),
    el('button', { type: 'button', class: 'hcard accent-health', 'data-goto': 'health' },
      el('span', { class: 'hlabel' }, 'Schritte heute'),
      el('b', { class: 'hbig' }, fmtInt(today.steps)),
      el('div', { class: 'progress' }, progress),
      el('small', { class: 'muted' }, [today.distance_m != null ? fmt1(today.distance_m / 1000) + ' km' : null,
        `Ziel ${fmtInt(STEP_GOAL)}`].filter(Boolean).join(' · '))),
    el('button', { type: 'button', class: 'hcard accent-sleep', 'data-goto': 'health' },
      el('span', { class: 'hlabel' }, 'Schlaf'),
      el('b', { class: 'hbig' }, night ? fmtDur(night.asleep_min) : '–'),
      parts.length > 1 ? stageBar(parts) : null,
      el('small', { class: 'muted' }, night ? `${fmtTime(night.start)}–${fmtTime(night.end)}` : 'Keine Daten')),
    el('button', { type: 'button', class: 'hcard accent-heart', 'data-goto': 'health' },
      el('span', { class: 'hlabel' }, 'Ruhepuls'),
      el('b', { class: 'hbig' }, rhr ? String(rhr.bpm) : '–', rhr ? el('small', {}, ' bpm') : null),
      el('small', { class: 'muted' }, rhr ? 'zuletzt ' + fmtDay(rhr.date) : 'Keine Daten')),
    el('button', { type: 'button', class: 'hcard accent-heart', 'data-goto': 'health' },
      el('span', { class: 'hlabel' }, 'Gewicht'),
      el('b', { class: 'hbig' }, data.weight ? fmt1(data.weight.kg) : '–', data.weight ? el('small', {}, ' kg') : null),
      el('small', { class: 'muted' }, data.weight?.date ? 'gemessen ' + fmtDay(data.weight.date) : 'Keine Daten')),
  );
}

// Ausführliche Auswertung im Reiter Gesundheit
function renderDetail() {
  $('health-refresh').hidden = !data?.connected;
  $('health-refresh').disabled = loading;
  $('health-refresh').textContent = loading ? 'Lädt …' : 'Neu laden';
  $('health-span').hidden = !data?.connected;
  for (const b of document.querySelectorAll('#health-span [data-span]')) {
    b.setAttribute('aria-pressed', String(Number(b.dataset.span) === span));
    b.disabled = loading;
  }
  const box = $('health-box');
  const err = error && el('p', { class: 'error' }, error);

  if (!data) { fill(box, el('p', { class: 'muted' }, loading ? 'Lade …' : ''), err); return; }
  if (!data.connected) { fill(box, connectPanel(), err); return; }

  const days = data.days ?? [];
  const dense = days.length > 10;
  const periodLabel = `${days.length || span} Tage`;

  // Aktivität
  const withSteps = days.filter((d) => d.steps != null);
  const best = withSteps.reduce((b, d) => (!b || d.steps > b.steps ? d : b), null);
  const goalDays = withSteps.filter((d) => d.steps >= STEP_GOAL).length;
  const activity = el('article', { class: 'panel accent-health wide' },
    el('header', {}, el('h2', {}, 'Aktivität'), el('small', { class: 'muted' }, periodLabel)),
    el('div', { class: 'stats' },
      stat(fmtInt(avg(withSteps.map((d) => d.steps))), 'Ø Schritte pro Tag'),
      stat(fmtInt(sum(days.map((d) => d.steps))), 'Schritte gesamt'),
      stat(best ? fmtInt(best.steps) : '–', best ? `bester Tag (${weekday(best.date)}, ${fmtDay(best.date)})` : 'bester Tag'),
      stat(`${goalDays} / ${withSteps.length}`, `Tage mit ${fmtInt(STEP_GOAL)} Schritten`),
      stat(fmt1(sum(days.map((d) => d.distance_m)) / 1000) + ' km', 'Distanz gesamt'),
      stat(fmtInt(avg(days.map((d) => d.azm))) + ' min', 'Ø Aktivzonen pro Tag'),
      stat(fmtInt(avg(days.map((d) => d.kcal))), 'Ø Kalorien pro Tag'),
      stat(fmtInt(avg(days.map((d) => d.floors))), 'Ø Stockwerke pro Tag'),
    ),
    bars(days.map((d) => ({ date: d.date, value: d.steps, text: fmtInt(d.steps) + ' Schritte',
      short: d.steps != null ? (d.steps >= 1000 ? fmt1(Math.round(d.steps / 100) / 10) + 'k' : String(d.steps)) : '' })),
    { goal: STEP_GOAL, cls: 'steps', label: `Schritte der letzten ${periodLabel}`, dense }),
  );

  // Schlaf
  const nights = [...mainNights().values()];
  const byDate = sleepByDate();
  const avgStage = (k) => avg(nights.map((n) => n[k]));
  const avgParts = [['deep', 'Tief', avgStage('deep_min')], ['light', 'Leicht', avgStage('light_min')],
    ['rem', 'REM', avgStage('rem_min')], ['awake', 'Wach', avgStage('awake_min')]].filter(([, , v]) => v);
  const last = lastNight();
  const sleep = el('article', { class: 'panel accent-sleep' },
    el('header', {}, el('h2', {}, 'Schlaf'), el('small', { class: 'muted' }, periodLabel)),
    nights.length ? [
      el('div', { class: 'stats' },
        stat(fmtDur(avg(nights.map((n) => n.asleep_min))), 'Ø Schlafdauer'),
        stat(last ? fmtDur(last.asleep_min) : '–', 'letzte Nacht'),
        stat(fmtClock(avg(nights.filter((n) => n.start).map((n) => clockMin(n.start, true)))), 'Ø eingeschlafen'),
        stat(fmtClock(avg(nights.filter((n) => n.end).map((n) => clockMin(n.end)))), 'Ø aufgewacht'),
        stat(`${nights.filter((n) => n.asleep_min >= SLEEP_GOAL).length} / ${nights.length}`, 'Nächte mit 7 h und mehr'),
      ),
      avgParts.length > 1 && el('small', { class: 'muted' }, 'Ø Schlafphasen pro Nacht'),
      avgParts.length > 1 && stageBar(avgParts),
      avgParts.length > 1 && stageLegend(avgParts),
      bars(days.map((d) => ({ date: d.date, value: byDate.get(d.date) ?? null, text: fmtDur(byDate.get(d.date)),
        short: byDate.has(d.date) ? fmt1(byDate.get(d.date) / 60) + 'h' : '' })),
      { goal: SLEEP_GOAL, cls: 'sleep', label: `Schlaf der letzten ${periodLabel}`, dense }),
    ] : el('p', { class: 'muted' }, 'Keine Schlafdaten in diesem Zeitraum.'),
  );

  // Herz & Atmung
  const rhr = data.resting_hr ?? [];
  const hrv = data.hrv ?? [];
  const heart = el('article', { class: 'panel accent-heart' },
    el('header', {}, el('h2', {}, 'Herz & Atmung'), el('small', { class: 'muted' }, periodLabel)),
    el('div', { class: 'stats' },
      stat(rhr.length ? `${rhr.at(-1).bpm} bpm` : '–', 'Ruhepuls zuletzt'),
      stat(rhr.length ? `${fmtInt(avg(rhr.map((r) => r.bpm)))} bpm` : '–', 'Ø Ruhepuls'),
      stat(hrv.length ? `${fmtInt(avg(hrv.map((r) => r.value)))} ms` : '–', 'Ø Herzfrequenz-Variabilität'),
      stat(data.spo2?.length ? `${fmt1(avg(data.spo2.map((r) => r.value)))} %` : '–', 'Ø Sauerstoff im Blut'),
      stat(data.resp?.length ? `${fmt1(avg(data.resp.map((r) => r.value)))} /min` : '–', 'Ø Atemfrequenz im Schlaf'),
    ),
    rhr.length > 1 && el('small', { class: 'muted' }, 'Ruhepuls'),
    spark(rhr.map((r) => ({ date: r.date, value: r.bpm })), { label: 'Verlauf Ruhepuls', unit: ' bpm' }),
    hrv.length > 1 && el('small', { class: 'muted' }, 'Herzfrequenz-Variabilität'),
    spark(hrv, { label: 'Verlauf Herzfrequenz-Variabilität', unit: ' ms' }),
  );

  // Gewicht (90 Tage)
  const ws = data.weights ?? [];
  const change = ws.length > 1 ? ws.at(-1).kg - ws[0].kg : null;
  const weight = el('article', { class: 'panel accent-heart' },
    el('header', {}, el('h2', {}, 'Gewicht'), el('small', { class: 'muted' }, '90 Tage')),
    ws.length ? [
      el('div', { class: 'stats' },
        stat(`${fmt1(ws.at(-1).kg)} kg`, 'zuletzt, ' + fmtDay(ws.at(-1).date)),
        stat(change != null ? `${change > 0 ? '+' : ''}${fmt1(change)} kg` : '–', `seit ${fmtDay(ws[0].date)}`),
        stat(String(ws.length), 'Messungen'),
      ),
      spark(ws.map((w) => ({ date: w.date, value: w.kg })), { label: 'Verlauf Gewicht', unit: ' kg', digits: 1 }),
      ws.length < 2 && el('small', { class: 'muted' }, 'Der Verlauf erscheint, sobald mindestens zwei Messungen da sind.'),
    ] : el('p', { class: 'muted' }, 'Keine Messungen in den letzten 90 Tagen.'),
  );

  // Trainings
  const list = data.workouts ?? [];
  const workouts = el('article', { class: 'panel accent-health' },
    el('header', {}, el('h2', {}, 'Trainings'), el('small', { class: 'muted' }, periodLabel)),
    list.length ? el('ul', { class: 'list workouts' }, list.map((w) => el('li', {},
      el('div', { class: 'row' }, el('b', {}, w.name),
        el('small', { class: 'muted' }, w.start ? new Date(w.start).toLocaleDateString('de-CH', { weekday: 'short', day: 'numeric', month: 'short' }) + ', ' + fmtTime(w.start) : '')),
      el('small', { class: 'muted' }, [
        w.minutes != null ? fmtDur(w.minutes) : null,
        w.distance_m ? fmt1(w.distance_m / 1000) + ' km' : null,
        w.kcal != null ? fmtInt(w.kcal) + ' kcal' : null,
        w.avg_hr != null ? 'Ø ' + w.avg_hr + ' bpm' : null,
      ].filter(Boolean).join(' · ')),
    ))) : el('p', { class: 'muted' }, 'Keine Trainings aufgezeichnet.'),
  );

  fill(box,
    el('div', { class: 'health-detail' }, activity, sleep, heart, weight, workouts),
    err,
    el('small', { class: 'muted foot' }, `Daten von ${data.account} über Google Health. Die Uhr synchronisiert nicht sofort, neue Werte können ein paar Minuten dauern.`),
  );
}
