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

const persistHistory = (history) => {
  const trimmed = history.slice(-CONFIG.storage.historyLimit);
  try {
    localStorage.setItem(CONFIG.storage.historyKey, JSON.stringify(trimmed));
  } catch {
    /* storage unavailable */
  }
  return trimmed;
};

export function loadHistory() {
  try {
    const raw = localStorage.getItem(CONFIG.storage.historyKey);
    const parsed = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    const { cleaned, changed } = stripLegacyIp(parsed);
    if (changed) return persistHistory(cleaned);
    return cleaned;
  } catch {
    return [];
  }
}

export function saveResult(result) {
  const history = loadHistory();
  history.push(result);
  return persistHistory(history);
}

export function deleteResult(ts) {
  const history = loadHistory();
  const next = history.filter((result) => result?.ts !== ts);
  if (next.length === history.length) return history;
  return persistHistory(next);
}

export function importHistory(entries) {
  if (!Array.isArray(entries)) throw new Error('File must contain a JSON array of results');
  const imported = entries
    .map((entry) => {
      if (!entry || typeof entry !== 'object' || !Number.isFinite(entry.ts)) return null;
      const { ip, ...rest } = entry;
      return rest;
    })
    .filter(Boolean);
  if (!imported.length) throw new Error('No valid results found in the file');

  const existing = loadHistory();
  const byTs = new Map();
  for (const entry of existing) {
    if (entry && Number.isFinite(entry.ts)) byTs.set(entry.ts, entry);
  }
  let added = 0;
  for (const entry of imported) {
    if (!byTs.has(entry.ts)) added += 1;
    byTs.set(entry.ts, entry);
  }
  const merged = [...byTs.values()].sort((a, b) => a.ts - b.ts);
  const saved = persistHistory(merged);
  return { added, total: saved.length };
}

export function clearHistory() {
  try {
    localStorage.removeItem(CONFIG.storage.historyKey);
  } catch {
    /* storage unavailable */
  }
}

const average = (values) => {
  if (!values.length) return null;
  return values.reduce((acc, value) => acc + value, 0) / values.length;
};

const median = (values) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

export function summarizeHistory(results) {
  const downloads = results.map((result) => result.download).filter(Number.isFinite);
  const uploads = results.map((result) => result.upload).filter(Number.isFinite);
  const pings = results.map((result) => result.ping).filter(Number.isFinite);
  return {
    count: results.length,
    avgDownload: average(downloads),
    avgUpload: average(uploads),
    medianPing: median(pings),
  };
}

const formatWhen = (ts) =>
  new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(ts));

const gradeSpan = (grade) => {
  if (!grade) return null;
  const span = document.createElement('span');
  span.className = `grade grade-${String(grade).toLowerCase()}`;
  span.textContent = grade;
  return span;
};

export function renderHistoryTable(tbody, results, formatSpeed, { onDelete } = {}) {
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
    ];
    for (const value of cells) {
      const td = document.createElement('td');
      td.textContent = value;
      tr.append(td);
    }

    const bloatTd = document.createElement('td');
    if (result.bufferbloatDown || result.bufferbloatUp) {
      const down = gradeSpan(result.bufferbloatDown);
      const up = gradeSpan(result.bufferbloatUp);
      if (down) bloatTd.append(down);
      else bloatTd.append('--');
      bloatTd.append(' / ');
      if (up) bloatTd.append(up);
      else bloatTd.append('--');
      bloatTd.title = 'Download / upload bufferbloat';
    } else if (result.bufferbloat) {
      bloatTd.append(gradeSpan(result.bufferbloat));
    } else {
      bloatTd.textContent = '--';
    }
    tr.append(bloatTd);

    if (onDelete) {
      const actionTd = document.createElement('td');
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'row-delete';
      button.textContent = '×';
      button.title = 'Delete result';
      button.setAttribute('aria-label', `Delete result from ${formatWhen(result.ts)}`);
      button.addEventListener('click', () => onDelete(result.ts));
      actionTd.append(button);
      tr.append(actionTd);
    }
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
  new Intl.DateTimeFormat(
    undefined,
    sameDay ? { hour: '2-digit', minute: '2-digit' } : { month: 'short', day: 'numeric' },
  ).format(new Date(ts));

const formatTooltipDate = (ts) =>
  new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(ts));

export function renderTrendChart(canvas, results, formatAxis, options = {}) {
  const { metric = 'both', formatValue = (key, value) => (value == null ? '--' : String(value)) } = options;
  const ctx = canvas.getContext('2d');
  const dpr = window.devicePixelRatio || 1;
  const { clientWidth: w, clientHeight: h } = canvas;
  if (!w || !h) return;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }

  const points = [...results].slice(-CONFIG.history.trendPoints);
  const styles = getComputedStyle(document.documentElement);
  const border = styles.getPropertyValue('--border').trim() || '#263149';
  const text = styles.getPropertyValue('--muted').trim() || '#93a1bd';
  const ink = styles.getPropertyValue('--text').trim() || '#eef2ff';
  const surface = styles.getPropertyValue('--surface').trim() || '#131a2d';
  const downColor = styles.getPropertyValue('--down').trim() || '#60a5fa';
  const upColor = styles.getPropertyValue('--up').trim() || '#34d399';
  const pingColor = styles.getPropertyValue('--warn').trim() || '#f59e0b';

  const defs = {
    download: { key: 'download', label: 'Download', color: downColor },
    upload: { key: 'upload', label: 'Upload', color: upColor },
    ping: { key: 'ping', label: 'Ping', color: pingColor },
  };
  const selected = metric === 'both' || !defs[metric] ? ['download', 'upload'] : [metric];
  const series = selected.map((key) => ({
    ...defs[key],
    values: points.map((point) => (Number.isFinite(point[key]) ? point[key] : 0)),
  }));

  const left = 34;
  const top = 24;
  const bottom = h - 18;
  const max = Math.max(...series.flatMap((item) => item.values), 1) * 1.15;

  const indexForX = (x) => {
    if (!points.length) return null;
    if (points.length === 1) return x >= left - 12 ? 0 : null;
    if (x < left - 12 || x > w + 12) return null;
    const ratio = (x - left) / Math.max(1, w - left);
    return Math.min(points.length - 1, Math.max(0, Math.round(ratio * (points.length - 1))));
  };

  const xForIndex = (index) =>
    points.length === 1 ? (left + w) / 2 : left + (index * (w - left)) / Math.max(1, points.length - 1);

  const yForValue = (value) => bottom - (value / max) * (bottom - top);

  const drawTooltip = (index) => {
    const point = points[index];
    const x = xForIndex(index);
    ctx.save();
    ctx.strokeStyle = border;
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(x, top);
    ctx.lineTo(x, bottom);
    ctx.stroke();
    ctx.setLineDash([]);

    for (const item of series) {
      const y = yForValue(item.values[index]);
      ctx.fillStyle = item.color;
      ctx.beginPath();
      ctx.arc(x, y, 4, 0, Math.PI * 2);
      ctx.fill();
    }

    const lines = [
      { text: formatTooltipDate(point.ts), muted: true },
      ...series.map((item) => ({
        text: `${item.label}: ${formatValue(item.key, point[item.key])}`,
        color: item.color,
      })),
    ];
    ctx.font = '11px system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    const lineHeight = 15;
    const boxW = Math.max(...lines.map((line) => ctx.measureText(line.text).width)) + 24;
    const boxH = lines.length * lineHeight + 10;
    const boxX = Math.min(Math.max(4, x + 12 + boxW > w ? x - boxW - 12 : x + 12), Math.max(4, w - boxW - 4));
    const boxY = top;
    ctx.fillStyle = surface;
    ctx.strokeStyle = border;
    ctx.lineWidth = 1;
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(boxX, boxY, boxW, boxH, 6);
    else ctx.rect(boxX, boxY, boxW, boxH);
    ctx.fill();
    ctx.stroke();

    lines.forEach((line, lineIndex) => {
      const cy = boxY + 12 + lineIndex * lineHeight;
      let textX = boxX + 8;
      if (line.color) {
        ctx.fillStyle = line.color;
        ctx.beginPath();
        ctx.arc(boxX + 12, cy, 3, 0, Math.PI * 2);
        ctx.fill();
        textX = boxX + 20;
      }
      ctx.fillStyle = line.muted ? text : ink;
      ctx.fillText(line.text, textX, cy);
    });
    ctx.restore();
  };

  const draw = (hoverIndex = null) => {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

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

    for (const item of series) {
      drawSeries(ctx, item.values, { max, x0: left, x1: w, y0: top, y1: bottom, color: item.color });
    }

    ctx.font = '11px system-ui, sans-serif';
    ctx.fillStyle = text;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.fillText(formatAxis(max), 0, 11);
    ctx.fillText('0', 0, bottom);

    let legendX = w;
    for (const item of [...series].reverse()) {
      const labelWidth = ctx.measureText(item.label).width;
      legendX -= labelWidth;
      ctx.fillStyle = text;
      ctx.textAlign = 'left';
      ctx.fillText(item.label, legendX, 11);
      legendX -= 16;
      ctx.strokeStyle = item.color;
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
      ctx.textBaseline = 'middle';
      ctx.fillText(formatAxisDate(points[0].ts, sameDay), left, h - 7);
      ctx.textAlign = 'right';
      ctx.fillText(formatAxisDate(points[points.length - 1].ts, sameDay), w, h - 7);
    }

    if (hoverIndex != null && points[hoverIndex]) drawTooltip(hoverIndex);
  };

  let hoverIndex = null;
  canvas.onpointermove = (event) => {
    const rect = canvas.getBoundingClientRect();
    const next = indexForX(event.clientX - rect.left);
    if (next !== hoverIndex) {
      hoverIndex = next;
      draw(hoverIndex);
    }
  };
  canvas.onpointerleave = () => {
    if (hoverIndex != null) {
      hoverIndex = null;
      draw(null);
    }
  };

  draw(null);
}
