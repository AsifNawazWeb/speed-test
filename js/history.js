import { CONFIG } from './config.js';
import { formatServer } from './colos.js';

const stripLegacyIp = (results) => {
  let changed = false;
  const cleaned = results.map((result) => {
    if (!result || typeof result !== 'object' || !('ip' in result)) return result;
    changed = true;
    const { ip, ...rest } = result;
    return rest;
  });
  return { cleaned, changed };
};

export function loadHistory() {
  try {
    const raw = localStorage.getItem(CONFIG.storage.historyKey);
    const parsed = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    const { cleaned, changed } = stripLegacyIp(parsed);
    if (changed) {
      try {
        localStorage.setItem(CONFIG.storage.historyKey, JSON.stringify(cleaned));
      } catch {
        /* storage unavailable */
      }
    }
    return cleaned;
  } catch {
    return [];
  }
}

export function saveResult(result) {
  const history = loadHistory();
  history.push(result);
  const trimmed = history.slice(-CONFIG.storage.historyLimit);
  try {
    localStorage.setItem(CONFIG.storage.historyKey, JSON.stringify(trimmed));
  } catch {
    /* storage unavailable */
  }
  return trimmed;
}

export function clearHistory() {
  try {
    localStorage.removeItem(CONFIG.storage.historyKey);
  } catch {
    /* storage unavailable */
  }
}

const formatWhen = (ts) =>
  new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(ts));

export function renderHistoryTable(tbody, results, formatSpeed) {
  tbody.textContent = '';
  const rows = [...results].reverse();
  for (const result of rows) {
    const tr = document.createElement('tr');
    const cells = [
      formatWhen(result.ts),
      result.server ? formatServer(result.server) : '--',
      result.ping == null ? '--' : `${Math.round(result.ping)} ms`,
      result.download == null ? '--' : formatSpeed(result.download),
      result.upload == null ? '--' : formatSpeed(result.upload),
      result.bufferbloat ?? '--',
    ];
    cells.forEach((value, index) => {
      const td = document.createElement('td');
      if (index === 5 && result.bufferbloat) {
        const span = document.createElement('span');
        span.className = `grade grade-${result.bufferbloat.toLowerCase()}`;
        span.textContent = value;
        td.append(span);
      } else {
        td.textContent = value;
      }
      tr.append(td);
    });
    tbody.append(tr);
  }
}

const drawSeries = (ctx, values, { max, x0, x1, y0, y1, color }) => {
  if (!values.length) return;
  const yFor = (value) => y1 - (value / max) * (y1 - y0);
  if (values.length === 1) {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc((x0 + x1) / 2, yFor(values[0]), 3, 0, Math.PI * 2);
    ctx.fill();
    return;
  }
  const stepX = (x1 - x0) / (values.length - 1);
  ctx.beginPath();
  values.forEach((value, index) => {
    const x = x0 + index * stepX;
    const y = yFor(value);
    if (index === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.strokeStyle = color;
  ctx.lineWidth = 2;
  ctx.lineJoin = 'round';
  ctx.stroke();
};

const formatAxisDate = (ts, sameDay) =>
  new Intl.DateTimeFormat(undefined, sameDay ? { hour: '2-digit', minute: '2-digit' } : { month: 'short', day: 'numeric' }).format(
    new Date(ts),
  );

export function renderTrendChart(canvas, results, formatAxis) {
  const ctx = canvas.getContext('2d');
  const dpr = window.devicePixelRatio || 1;
  const { clientWidth: w, clientHeight: h } = canvas;
  if (!w || !h) return;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const points = [...results].slice(-CONFIG.history.trendPoints);
  const styles = getComputedStyle(document.documentElement);
  const border = styles.getPropertyValue('--border').trim() || '#263149';
  const text = styles.getPropertyValue('--muted').trim() || '#93a1bd';
  const downColor = styles.getPropertyValue('--down').trim() || '#60a5fa';
  const upColor = styles.getPropertyValue('--up').trim() || '#34d399';

  const left = 34;
  const top = 24;
  const bottom = h - 18;

  ctx.strokeStyle = border;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(left, bottom + 0.5);
  ctx.lineTo(w, bottom + 0.5);
  ctx.stroke();

  if (!points.length) {
    ctx.fillStyle = text;
    ctx.font = '13px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('Run a test to see trends', w / 2, h / 2);
    return;
  }

  const down = points.map((point) => point.download ?? 0);
  const up = points.map((point) => point.upload ?? 0);
  const max = Math.max(...down, ...up, 1) * 1.15;

  drawSeries(ctx, down, { max, x0: left, x1: w, y0: top, y1: bottom, color: downColor });
  drawSeries(ctx, up, { max, x0: left, x1: w, y0: top, y1: bottom, color: upColor });

  ctx.font = '11px system-ui, sans-serif';
  ctx.fillStyle = text;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.fillText(formatAxis(max), 0, 11);
  ctx.fillText('0', 0, bottom);

  // Legend (Download / Upload)
  let legendX = w;
  for (const [label, color] of [
    ['Upload', upColor],
    ['Download', downColor],
  ]) {
    const labelWidth = ctx.measureText(label).width;
    legendX -= labelWidth;
    ctx.fillStyle = text;
    ctx.textAlign = 'left';
    ctx.fillText(label, legendX, 11);
    legendX -= 16;
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(legendX, 11);
    ctx.lineTo(legendX + 12, 11);
    ctx.stroke();
    legendX -= 10;
  }

  if (points.length >= 2) {
    const first = new Date(points[0].ts);
    const last = new Date(points[points.length - 1].ts);
    const sameDay = first.toDateString() === last.toDateString();
    ctx.fillStyle = text;
    ctx.font = '10px system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(formatAxisDate(points[0].ts, sameDay), left, h - 7);
    ctx.textAlign = 'right';
    ctx.fillText(formatAxisDate(points[points.length - 1].ts, sameDay), w, h - 7);
  }
}
