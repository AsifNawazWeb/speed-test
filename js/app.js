import { CONFIG, DURATIONS, DEFAULT_DURATION } from './config.js';
import {
  measureLatency,
  measureDownload,
  measureUpload,
  createLatencyMonitor,
  gradeBufferbloat,
} from './engine.js';
import { Gauge } from './gauge.js';
import { Sparkline } from './sparkline.js';
import {
  loadHistory,
  saveResult,
  deleteResult,
  importHistory,
  clearHistory,
  summarizeHistory,
  renderHistoryTable,
  renderTrendChart,
} from './history.js';
import {
  formatNumber,
  formatSpeed,
  toUnit,
  copySummary,
  shareCard,
  exportJson,
  exportCsv,
} from './share.js';
import { serverLabel } from './colos.js';
import { checkVpnLeak } from './leakcheck.js';

const $ = (id) => document.getElementById(id);

const els = {
  offlineBanner: $('offlineBanner'),
  iosInstallHint: $('iosInstallHint'),
  iosHintDismiss: $('iosHintDismiss'),
  installBtn: $('installBtn'),
  themeToggle: $('themeToggle'),
  statusLive: $('statusLive'),
  gauge: $('gauge'),
  speedValue: $('speedValue'),
  speedUnit: $('speedUnit'),
  phaseLabel: $('phaseLabel'),
  progressBar: $('progressBar'),
  startBtn: $('startBtn'),
  testError: $('testError'),
  testErrorText: $('testErrorText'),
  retryBtn: $('retryBtn'),
  sparkline: $('sparkline'),
  statPing: $('statPing'),
  statPingDetail: $('statPingDetail'),
  statJitter: $('statJitter'),
  statLoss: $('statLoss'),
  statDownload: $('statDownload'),
  statUpload: $('statUpload'),
  statBufferbloat: $('statBufferbloat'),
  statBufferbloatUnit: $('statBufferbloatUnit'),
  statBufferbloatDetail: $('statBufferbloatDetail'),
  infoServer: $('infoServer'),
  infoType: $('infoType'),
  infoDownlink: $('infoDownlink'),
  infoRtt: $('infoRtt'),
  leakCheckBtn: $('leakCheckBtn'),
  leakResult: $('leakResult'),
  leakStatus: $('leakStatus'),
  leakPublicIp: $('leakPublicIp'),
  leakWebrtcIps: $('leakWebrtcIps'),
  leakMismatchIps: $('leakMismatchIps'),
  leakLocal: $('leakLocal'),
  leakMessage: $('leakMessage'),
  resultContext: $('resultContext'),
  resultDelta: $('resultDelta'),
  shareBtn: $('shareBtn'),
  copyBtn: $('copyBtn'),
  exportJsonBtn: $('exportJsonBtn'),
  exportCsvBtn: $('exportCsvBtn'),
  clearHistoryBtn: $('clearHistoryBtn'),
  importJsonBtn: $('importJsonBtn'),
  importInput: $('importInput'),
  historySummary: $('historySummary'),
  trendChart: $('trendChart'),
  historyBody: $('historyBody'),
  historyEmpty: $('historyEmpty'),
  toast: $('toast'),
};

const settings = {
  unit: 'mbps',
  duration: DEFAULT_DURATION,
  theme: 'system',
  chartMetric: 'both',
};

const loadSettings = () => {
  try {
    const raw = localStorage.getItem(CONFIG.storage.settingsKey);
    if (raw) Object.assign(settings, JSON.parse(raw));
  } catch {
    /* storage unavailable */
  }
};

const saveSettings = () => {
  try {
    localStorage.setItem(CONFIG.storage.settingsKey, JSON.stringify(settings));
  } catch {
    /* storage unavailable */
  }
};

loadSettings();
if (settings.duration === 'quick') settings.duration = '10s';
if (settings.duration === 'full') settings.duration = '30s';
if (!DURATIONS[settings.duration]) settings.duration = DEFAULT_DURATION;
if (!['system', 'light', 'dark'].includes(settings.theme)) settings.theme = 'system';
if (!['both', 'download', 'upload', 'ping'].includes(settings.chartMetric)) settings.chartMetric = 'both';

const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');
const resolveTheme = (mode) => (mode === 'system' ? (darkQuery.matches ? 'dark' : 'light') : mode);
document.documentElement.dataset.theme = resolveTheme(settings.theme);

const gauge = new Gauge(els.gauge);
const sparkline = new Sparkline(els.sparkline);

let state = 'idle';
let activeController = null;
let lastResult = null;
let lastSample = null;
let emaSpeed = 0;
let deferredPrompt = null;
let toastTimer = null;

const unitLabel = () => (settings.unit === 'mbs' ? 'MB/s' : 'Mbps');

const displaySpeed = (mbps) => {
  els.speedValue.textContent = formatNumber(toUnit(mbps, settings.unit));
  els.speedUnit.textContent = unitLabel();
};

const setPhase = (label, progress) => {
  els.phaseLabel.textContent = label;
  if (progress != null) els.progressBar.style.width = `${Math.min(100, progress * 100)}%`;
};

const announce = (message) => {
  els.statusLive.textContent = '';
  // Yield a tick so repeated announcements are still picked up by screen readers.
  setTimeout(() => {
    els.statusLive.textContent = message;
  }, 10);
};

const showToast = (message) => {
  els.toast.textContent = message;
  els.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    els.toast.hidden = true;
  }, 2600);
};

const showTestError = (message) => {
  els.testErrorText.textContent = message;
  els.testError.hidden = false;
};

const hideTestError = () => {
  els.testError.hidden = true;
  els.testErrorText.textContent = '';
};

const themeLabels = { system: 'System', light: 'Light', dark: 'Dark' };

const updateThemeUI = () => {
  const label = themeLabels[settings.theme] || 'System';
  els.themeToggle.textContent = `Theme: ${label}`;
  els.themeToggle.setAttribute('aria-label', `Color theme: ${label}. Click to change.`);
};

const setRunning = (running) => {
  state = running ? 'running' : 'idle';
  els.startBtn.textContent = running ? 'Stop' : 'Start test';
  els.startBtn.classList.toggle('btn-primary', !running);
  els.startBtn.classList.toggle('btn-danger', running);
  document.body.classList.toggle('is-running', running);
};

const updateUnitLabels = () => {
  els.statDownload.nextElementSibling.textContent = unitLabel();
  els.statUpload.nextElementSibling.textContent = unitLabel();
  els.speedUnit.textContent = unitLabel();
};

const resetStats = () => {
  els.statPing.textContent = '--';
  els.statPingDetail.textContent = '';
  els.statJitter.textContent = '--';
  els.statLoss.textContent = '--';
  els.statDownload.textContent = '--';
  els.statUpload.textContent = '--';
  els.statBufferbloat.textContent = '--';
  els.statBufferbloatUnit.textContent = '';
  els.statBufferbloatDetail.textContent = '';
  els.resultContext.textContent = '';
  els.resultDelta.textContent = '';
  els.resultDelta.className = 'delta';
};

const renderBufferbloat = (result) => {
  if (result.bufferbloatDown || result.bufferbloatUp) {
    els.statBufferbloat.textContent = `${result.bufferbloatDown ?? '--'} / ${result.bufferbloatUp ?? '--'}`;
    els.statBufferbloatUnit.textContent = '↓ / ↑';
    const parts = [];
    if (result.bufferbloatDownIncrease != null) {
      parts.push(`↓ +${formatNumber(result.bufferbloatDownIncrease, 0)} ms`);
    }
    if (result.bufferbloatUpIncrease != null) {
      parts.push(`↑ +${formatNumber(result.bufferbloatUpIncrease, 0)} ms`);
    }
    els.statBufferbloatDetail.textContent = parts.length ? `${parts.join(' · ')} under load` : '';
    return;
  }
  els.statBufferbloat.textContent = result.bufferbloat ?? '--';
  els.statBufferbloatUnit.textContent = '';
  els.statBufferbloatDetail.textContent =
    result.bufferbloatIncrease == null ? '' : `+${formatNumber(result.bufferbloatIncrease, 0)} ms under load`;
};

const renderResult = (result) => {
  els.statPing.textContent = result.ping == null ? '--' : formatNumber(result.ping, 0);
  els.statPingDetail.textContent = result.pingMin == null ? '' : `min ${formatNumber(result.pingMin, 0)} ms`;
  els.statJitter.textContent = result.jitter == null ? '--' : formatNumber(result.jitter, 0);
  els.statLoss.textContent = result.loss == null ? '--' : formatNumber(result.loss, 1);
  els.statDownload.textContent = result.download == null ? '--' : formatNumber(toUnit(result.download, settings.unit));
  els.statUpload.textContent = result.upload == null ? '--' : formatNumber(toUnit(result.upload, settings.unit));
  renderBufferbloat(result);
  displaySpeed(result.download ?? 0);
};

const renderResultContext = (result) => {
  const parts = [];
  if (result.duration) parts.push(`Test: ${result.duration} per phase`);
  if (result.server) parts.push(`Server: ${serverLabel(result.server)}`);
  if (result.connection?.effectiveType) parts.push(`Network: ${result.connection.effectiveType.toUpperCase()}`);
  els.resultContext.textContent = parts.join(' · ');
};

const updateDelta = (result, previous) => {
  if (!previous) return;
  const parts = [];
  let downloadChange = null;
  let uploadChange = null;
  if (previous.download && result.download != null) {
    downloadChange = ((result.download - previous.download) / previous.download) * 100;
    parts.push(`${downloadChange >= 0 ? '+' : ''}${formatNumber(downloadChange, 1)}% download`);
  }
  if (previous.upload && result.upload != null) {
    uploadChange = ((result.upload - previous.upload) / previous.upload) * 100;
    parts.push(`${uploadChange >= 0 ? '+' : ''}${formatNumber(uploadChange, 1)}% upload`);
  }
  if (previous.ping != null && result.ping != null) {
    const pingChange = result.ping - previous.ping;
    parts.push(`${pingChange >= 0 ? '+' : ''}${formatNumber(pingChange, 0)} ms ping`);
  }
  if (!parts.length) return;
  const primary = downloadChange ?? uploadChange;
  let tone = '';
  if (primary != null) tone = primary >= 0 ? 'positive' : 'negative';
  if (downloadChange != null && uploadChange != null && Math.sign(downloadChange) !== Math.sign(uploadChange)) {
    tone = '';
  }
  els.resultDelta.textContent = `${parts.join(' · ')} vs previous run`;
  els.resultDelta.className = `delta ${tone}`.trim();
};

const chartLabels = {
  both: 'download and upload',
  download: 'download',
  upload: 'upload',
  ping: 'ping',
};

const updateChartMetricButtons = () => {
  document.querySelectorAll('#trendMetric [data-metric]').forEach((button) => {
    button.classList.toggle('is-active', button.dataset.metric === settings.chartMetric);
  });
  els.trendChart.setAttribute(
    'aria-label',
    `History trend chart: ${chartLabels[settings.chartMetric] || chartLabels.both}`,
  );
};

const handleDeleteResult = (ts) => {
  deleteResult(ts);
  refreshHistoryUI();
  showToast('Result deleted');
};

const refreshHistoryUI = () => {
  const history = loadHistory();
  renderHistoryTable(
    els.historyBody,
    history,
    (mbps) => formatSpeed(mbps, settings.unit),
    { onDelete: handleDeleteResult },
  );
  const metric = settings.chartMetric;
  const axisFormatter =
    metric === 'ping' ? (value) => `${formatNumber(value, 0)} ms` : (value) => formatSpeed(value, settings.unit);
  renderTrendChart(els.trendChart, history, axisFormatter, {
    metric,
    formatValue: (key, value) => {
      if (value == null) return '--';
      return key === 'ping' ? `${formatNumber(value, 0)} ms` : formatSpeed(value, settings.unit);
    },
  });
  updateChartMetricButtons();

  const summary = summarizeHistory(history);
  if (history.length) {
    const parts = [`${summary.count} ${summary.count === 1 ? 'test' : 'tests'}`];
    if (summary.avgDownload != null) parts.push(`avg ↓ ${formatSpeed(summary.avgDownload, settings.unit)}`);
    if (summary.avgUpload != null) parts.push(`avg ↑ ${formatSpeed(summary.avgUpload, settings.unit)}`);
    if (summary.medianPing != null) parts.push(`median ping ${formatNumber(summary.medianPing, 0)} ms`);
    els.historySummary.textContent = parts.join(' · ');
  } else {
    els.historySummary.textContent = '';
  }

  els.historyEmpty.hidden = history.length > 0;
  els.exportJsonBtn.disabled = history.length === 0;
  els.exportCsvBtn.disabled = history.length === 0;
  els.clearHistoryBtn.disabled = history.length === 0;
};

const applyTheme = () => {
  document.documentElement.dataset.theme = resolveTheme(settings.theme);
  updateThemeUI();
  gauge.refreshColors();
  sparkline.refreshColors();
  refreshHistoryUI();
};

const getConnection = () =>
  navigator.connection || navigator.mozConnection || navigator.webkitConnection;

const getConnectionSnapshot = () => {
  const connection = getConnection();
  if (!connection) return null;
  const snapshot = {
    effectiveType: connection.effectiveType || null,
    downlink: connection.downlink ?? null,
    rtt: connection.rtt ?? null,
  };
  return snapshot.effectiveType || snapshot.downlink != null || snapshot.rtt != null ? snapshot : null;
};

const updateConnectionInfo = () => {
  const connection = getConnection();
  els.infoType.textContent = connection?.effectiveType ? connection.effectiveType.toUpperCase() : '--';
  els.infoDownlink.textContent = connection?.downlink != null ? `${connection.downlink} Mbps` : '--';
  els.infoRtt.textContent = connection?.rtt != null ? `${connection.rtt} ms` : '--';
};

const leakStatusLabels = {
  clean: 'No WebRTC leak detected',
  leak: 'Possible WebRTC leak',
  inconclusive: 'Leak check inconclusive',
  error: 'Leak check failed',
};

const leakReasonMessages = {
  'ip-match': 'WebRTC public IP matches your Cloudflare public IP.',
  'ip-mismatch':
    'WebRTC exposed a public IP that differs from your Cloudflare public IP. This can indicate a VPN or proxy leak.',
  'webrtc-unsupported': 'WebRTC is not available in this browser, so a WebRTC leak could not be checked.',
  'webrtc-failed': 'The WebRTC leak check could not complete. A VPN, extension, or browser setting may be blocking it.',
  'webrtc-timeout': 'The WebRTC check timed out. STUN traffic may be blocked by your VPN or firewall.',
  'no-public-candidates':
    'No public WebRTC candidates were found. WebRTC may be disabled or STUN may be blocked.',
  'public-ip-unavailable': 'Could not determine your public IP for comparison.',
};

const formatIpList = (ips) => (ips?.length ? ips.join(', ') : 'None detected');

const renderLeakResult = (result) => {
  const status = result.status || 'error';
  const label = leakStatusLabels[status] || 'Leak check complete';
  els.leakResult.hidden = false;
  els.leakStatus.textContent = label;
  els.leakStatus.className = `leak-status status-${status}`;
  els.leakPublicIp.textContent = result.publicIp ?? '--';
  els.leakWebrtcIps.textContent = formatIpList(result.publicIps);
  els.leakMismatchIps.textContent = formatIpList(result.leakedIps);

  const localParts = [];
  if (result.mdnsHosts?.length) localParts.push(`${result.mdnsHosts.length} mDNS-protected`);
  if (result.privateHosts?.length) localParts.push(`private IP exposed: ${result.privateHosts.join(', ')}`);
  els.leakLocal.textContent = localParts.length ? localParts.join(' · ') : 'None detected';

  let message = result.message || leakReasonMessages[result.reason] || 'Check complete.';
  if (result.reason === 'public-ip-failed') {
    message = `Could not determine your public IP (${result.message}). Check your connection and try again.`;
  } else if (result.reason === 'webrtc-failed' && result.message) {
    message = `WebRTC check could not complete: ${result.message}.`;
  }
  els.leakMessage.textContent = message;
  announce(`VPN leak check: ${label}. ${message}`);
};

const runLeakCheck = async () => {
  if (els.leakCheckBtn.disabled) return;
  const button = els.leakCheckBtn;
  const originalLabel = button.textContent;
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  button.textContent = 'Checking...';
  els.leakResult.hidden = true;
  announce('Checking for VPN leaks');
  try {
    renderLeakResult(await checkVpnLeak());
  } catch (error) {
    renderLeakResult({
      status: 'error',
      reason: 'unexpected',
      message: error?.message || 'Unexpected error while checking for leaks',
    });
  } finally {
    button.disabled = false;
    button.removeAttribute('aria-busy');
    button.textContent = originalLabel;
  }
};

const onPingProgress = ({ done, total, ping, pingMin, jitter, loss }) => {
  setPhase(`Measuring latency... ${done}/${total}`, done / total);
  els.statPing.textContent = ping == null ? '--' : formatNumber(ping, 0);
  els.statPingDetail.textContent = pingMin == null ? '' : `min ${formatNumber(pingMin, 0)} ms`;
  els.statJitter.textContent = jitter == null ? '--' : formatNumber(jitter, 0);
  els.statLoss.textContent = formatNumber(loss, 1);
};

const resetLive = () => {
  lastSample = null;
  emaSpeed = 0;
};

const onSpeedSample = (sample) => {
  if (lastSample) {
    const dt = (sample.t - lastSample.t) / 1000;
    const bytes = sample.bytes - lastSample.bytes;
    if (dt > 0) {
      const instant = (bytes * 8) / dt / 1e6;
      emaSpeed = emaSpeed ? emaSpeed * 0.6 + instant * 0.4 : instant;
      displaySpeed(emaSpeed);
      gauge.setValue(emaSpeed);
      sparkline.push(emaSpeed);
    }
  }
  lastSample = sample;
};

const onSpeedProgress = ({ elapsedMs, durationMs }) => {
  setPhase(els.phaseLabel.textContent, elapsedMs / durationMs);
};

const finishResult = (result) => {
  const previous = loadHistory().at(-1) ?? null;
  saveResult(result);
  updateDelta(result, previous);
  lastResult = result;
  renderResult(result);
  renderResultContext(result);
  gauge.setValue(result.download ?? 0);
  setPhase('Test complete', 1);
  announce(
    `Test complete. Download ${formatSpeed(result.download, settings.unit)}, upload ${formatSpeed(result.upload, settings.unit)}, ping ${formatNumber(result.ping, 0)} milliseconds.`,
  );
  els.shareBtn.disabled = false;
  els.copyBtn.disabled = false;
  refreshHistoryUI();
};

async function runTest() {
  if (state === 'running') return;

  const controller = new AbortController();
  activeController = controller;
  lastResult = null;
  els.shareBtn.disabled = true;
  els.copyBtn.disabled = true;
  hideTestError();
  gauge.reset();
  sparkline.clear();
  resetStats();
  resetLive();
  setRunning(true);
  document.body.dataset.phase = '';

  const durationMs = DURATIONS[settings.duration] ?? DURATIONS[DEFAULT_DURATION];
  const result = {
    ts: Date.now(),
    duration: settings.duration,
    durationMs,
    connection: getConnectionSnapshot(),
  };
  const monitor = createLatencyMonitor();

  try {
    if (!navigator.onLine) throw new Error('No internet connection');

    setPhase('Measuring latency...', 0);
    announce('Measuring latency');
    document.body.dataset.phase = 'ping';
    const latency = await measureLatency({ signal: controller.signal, onProgress: onPingProgress });
    if (controller.signal.aborted) return;
    if (latency.ping == null) {
      throw new Error(
        'Latency test failed. Could not reach the Cloudflare speed servers — check your connection, VPN, or ad-blocker and try again.',
      );
    }
    Object.assign(result, {
      ping: latency.ping,
      pingMin: latency.pingMin,
      jitter: latency.jitter,
      loss: latency.loss,
      server: latency.server,
    });
    if (latency.server) els.infoServer.textContent = serverLabel(latency.server);

    monitor.setPhase('download');
    monitor.start();

    resetLive();
    sparkline.clear();
    document.body.dataset.phase = 'download';
    setPhase('Testing download...', 0);
    announce('Testing download');
    const download = await measureDownload({
      durationMs,
      signal: controller.signal,
      onSample: onSpeedSample,
      onProgress: onSpeedProgress,
    });
    if (controller.signal.aborted) return;
    if (!(download.bytes > 0) || !(download.mbps > 0)) {
      throw new Error(
        'Download test failed. No data was transferred from Cloudflare — check your connection, firewall, or ad-blocker and try again.',
      );
    }
    result.download = download.mbps;
    els.statDownload.textContent = formatNumber(toUnit(download.mbps, settings.unit));
    gauge.setValue(download.mbps);
    displaySpeed(download.mbps);

    monitor.setPhase('upload');
    resetLive();
    sparkline.clear();
    document.body.dataset.phase = 'upload';
    setPhase('Testing upload...', 0);
    announce('Testing upload');
    const upload = await measureUpload({
      durationMs,
      signal: controller.signal,
      onSample: onSpeedSample,
      onProgress: onSpeedProgress,
    });
    if (controller.signal.aborted) return;
    if (!(upload.bytes > 0) || !(upload.mbps > 0)) {
      throw new Error(
        'Upload test failed. No data was transferred to Cloudflare — check your connection, firewall, or ad-blocker and try again.',
      );
    }
    result.upload = upload.mbps;
    els.statUpload.textContent = formatNumber(toUnit(upload.mbps, settings.unit));
    gauge.setValue(upload.mbps);
    displaySpeed(upload.mbps);

    monitor.stop();
    const downBloat = gradeBufferbloat(result.ping, monitor.phases.download);
    const upBloat = gradeBufferbloat(result.ping, monitor.phases.upload);
    result.bufferbloatDown = downBloat.grade;
    result.bufferbloatDownIncrease = downBloat.increaseMs;
    result.bufferbloatUp = upBloat.grade;
    result.bufferbloatUpIncrease = upBloat.increaseMs;
    let worst = downBloat;
    if (upBloat.increaseMs != null && (downBloat.increaseMs == null || upBloat.increaseMs > downBloat.increaseMs)) {
      worst = upBloat;
    }
    result.bufferbloat = worst.grade ?? null;
    result.bufferbloatIncrease = worst.increaseMs ?? null;
    finishResult(result);
  } catch (error) {
    if (controller.signal.aborted) {
      setPhase('Test cancelled', 0);
      announce('Test cancelled');
    } else {
      setPhase('Test failed', 0);
      showTestError(error.message);
      announce(`Test failed: ${error.message}`);
      console.error(error);
    }
  } finally {
    monitor.stop();
    activeController = null;
    document.body.dataset.phase = '';
    setRunning(false);
  }
}

els.startBtn.addEventListener('click', () => {
  if (state === 'running') {
    activeController?.abort();
    return;
  }
  runTest();
});

els.retryBtn.addEventListener('click', () => {
  hideTestError();
  runTest();
});

els.leakCheckBtn.addEventListener('click', runLeakCheck);

const durationButtons = [...document.querySelectorAll('[data-duration]')];
const setDuration = (duration) => {
  settings.duration = DURATIONS[duration] ? duration : DEFAULT_DURATION;
  durationButtons.forEach((button) => {
    button.classList.toggle('is-active', button.dataset.duration === settings.duration);
  });
  saveSettings();
};
durationButtons.forEach((button) => {
  button.addEventListener('click', () => setDuration(button.dataset.duration));
});

const applyUnit = (unit) => {
  settings.unit = unit;
  $('unitMbps').classList.toggle('is-active', unit === 'mbps');
  $('unitMBs').classList.toggle('is-active', unit === 'mbs');
  updateUnitLabels();
  saveSettings();
  if (lastResult) renderResult(lastResult);
  refreshHistoryUI();
};

$('unitMbps').addEventListener('click', () => applyUnit('mbps'));
$('unitMBs').addEventListener('click', () => applyUnit('mbs'));

document.querySelectorAll('#trendMetric [data-metric]').forEach((button) => {
  button.addEventListener('click', () => {
    settings.chartMetric = button.dataset.metric;
    saveSettings();
    updateChartMetricButtons();
    refreshHistoryUI();
  });
});

const nextTheme = { system: 'light', light: 'dark', dark: 'system' };

els.themeToggle.addEventListener('click', () => {
  settings.theme = nextTheme[settings.theme] ?? 'system';
  saveSettings();
  applyTheme();
});

darkQuery.addEventListener?.('change', () => {
  if (settings.theme === 'system') applyTheme();
});

els.shareBtn.addEventListener('click', async () => {
  if (!lastResult) return;
  const ok = await shareCard(lastResult, settings.unit);
  if (ok) showToast('Share card ready');
  else showToast('Sharing not available');
});

els.copyBtn.addEventListener('click', async () => {
  if (!lastResult) return;
  const ok = await copySummary(lastResult, settings.unit);
  els.copyBtn.textContent = ok ? 'Copied!' : 'Copy failed';
  showToast(ok ? 'Summary copied' : 'Copy failed');
  setTimeout(() => {
    els.copyBtn.textContent = 'Copy summary';
  }, 1500);
});

els.exportJsonBtn.addEventListener('click', () => {
  const history = loadHistory();
  if (!history.length) return;
  exportJson(history);
  showToast(`Exported ${history.length} result${history.length === 1 ? '' : 's'} as JSON`);
});

els.exportCsvBtn.addEventListener('click', () => {
  const history = loadHistory();
  if (!history.length) return;
  exportCsv(history);
  showToast(`Exported ${history.length} result${history.length === 1 ? '' : 's'} as CSV`);
});

els.importJsonBtn.addEventListener('click', () => {
  els.importInput.value = '';
  els.importInput.click();
});

els.importInput.addEventListener('change', async () => {
  const file = els.importInput.files?.[0];
  if (!file) return;
  try {
    const parsed = JSON.parse(await file.text());
    const { added, total } = importHistory(parsed);
    refreshHistoryUI();
    showToast(
      added
        ? `Imported ${added} result${added === 1 ? '' : 's'} (${total} total)`
        : `No new results imported (${total} total)`,
    );
  } catch (error) {
    showToast(`Import failed: ${error.message}`);
  } finally {
    els.importInput.value = '';
  }
});

els.clearHistoryBtn.addEventListener('click', () => {
  if (!window.confirm('Delete all saved test results?')) return;
  clearHistory();
  refreshHistoryUI();
  showToast('History cleared');
});

window.addEventListener('online', () => {
  els.offlineBanner.hidden = true;
  updateConnectionInfo();
});
window.addEventListener('offline', () => {
  els.offlineBanner.hidden = false;
});

window.addEventListener('beforeinstallprompt', (event) => {
  event.preventDefault();
  deferredPrompt = event;
  els.installBtn.hidden = false;
});

els.installBtn.addEventListener('click', async () => {
  if (!deferredPrompt) return;
  deferredPrompt.prompt();
  await deferredPrompt.userChoice;
  deferredPrompt = null;
  els.installBtn.hidden = true;
});

window.addEventListener('appinstalled', () => {
  els.installBtn.hidden = true;
  deferredPrompt = null;
});

const iosHintKey = 'speedtest.iosHintDismissed.v1';
const isIosDevice =
  /iphone|ipad|ipod/i.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isStandalone =
  window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
const maybeShowIosHint = () => {
  if (!isIosDevice || isStandalone) return;
  let dismissed = false;
  try {
    dismissed = localStorage.getItem(iosHintKey) === '1';
  } catch {
    /* storage unavailable */
  }
  els.iosInstallHint.hidden = dismissed;
};
els.iosHintDismiss.addEventListener('click', () => {
  els.iosInstallHint.hidden = true;
  try {
    localStorage.setItem(iosHintKey, '1');
  } catch {
    /* storage unavailable */
  }
});

let resizeTimer = null;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => refreshHistoryUI(), 150);
});

const connection = getConnection();
connection?.addEventListener?.('change', updateConnectionInfo);

if ('serviceWorker' in navigator && window.isSecureContext) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  });
}

const init = () => {
  applyUnit(settings.unit);
  setDuration(settings.duration);
  updateThemeUI();
  els.offlineBanner.hidden = navigator.onLine;
  updateConnectionInfo();
  const latestWithServer = loadHistory()
    .slice()
    .reverse()
    .find((entry) => entry.server);
  if (latestWithServer) els.infoServer.textContent = serverLabel(latestWithServer.server);
  refreshHistoryUI();
  displaySpeed(0);
  maybeShowIosHint();

  const params = new URLSearchParams(window.location.search);
  if (params.has('autostart')) {
    params.delete('autostart');
    const query = params.toString();
    window.history.replaceState(
      null,
      '',
      `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`,
    );
    runTest();
  }
};

init();
