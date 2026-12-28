import test from 'node:test';
import assert from 'node:assert/strict';

import { CONFIG, DURATIONS, DEFAULT_DURATION } from '../js/config.js';
import {
  parseServerTiming,
  computeSpeedMbps,
  median,
  jitter,
  gradeBufferbloat,
  measureLatency,
  measureDownload,
  createLatencyMonitor,
} from '../js/engine.js';
import { formatServer, serverLabel } from '../js/colos.js';
import {
  loadHistory,
  deleteResult,
  importHistory,
  summarizeHistory,
} from '../js/history.js';
import { buildSummary, buildCsv, formatSpeed, toUnit, bufferbloatLabel } from '../js/share.js';

test('parseServerTiming reads Cloudflare cfL4 RTT fields in ms', () => {
  const header = 'cfL4;desc="?proto=TCP&rtt=25592&min_rtt=23828&rtt_var=6882&sent=5"';
  assert.deepEqual(parseServerTiming(header), { rtt: 25.592, minRtt: 23.828, rttVar: 6.882 });
  assert.equal(parseServerTiming(''), null);
  assert.equal(parseServerTiming('cfSpeedEdge;dur=3'), null);
});

test('computeSpeedMbps excludes ramp-up and uses the recent rolling window', () => {
  const samples = [
    { t: 0, bytes: 0 },
    { t: 1000, bytes: 0 },
    { t: 2000, bytes: 1_000_000 },
    { t: 3000, bytes: 2_000_000 },
    { t: 4000, bytes: 3_000_000 },
    { t: 5000, bytes: 4_000_000 },
    { t: 9000, bytes: 24_000_000 },
    { t: 10000, bytes: 29_000_000 },
  ];
  const rolling = computeSpeedMbps(samples, { rampMs: 1000, windowMs: 5000 });
  const whole = computeSpeedMbps(samples, { rampMs: 1000 });
  assert.equal(Number(rolling.toFixed(2)), 40);
  assert.ok(whole < 30);
  assert.equal(computeSpeedMbps([], {}), 0);
});

test('median, jitter and bufferbloat grading', () => {
  assert.equal(median([5, 1, 3]), 3);
  assert.equal(median([1, 2, 3, 4]), 2.5);
  assert.equal(median([]), null);
  assert.equal(jitter([10, 14, 10]), 4);
  assert.equal(jitter([10]), null);

  assert.deepEqual(gradeBufferbloat(20, [30, 40, 45]), { grade: 'A', increaseMs: 20, loadedMs: 40 });
  assert.deepEqual(gradeBufferbloat(20, [100, 110]), { grade: 'C', increaseMs: 85, loadedMs: 105 });
  assert.equal(gradeBufferbloat(null, [30]).grade, null);
});

test('server labels map known colos and fall back to the raw code', () => {
  assert.equal(formatServer('khi'), 'Karachi (KHI)');
  assert.equal(formatServer('ZZZ'), 'ZZZ');
  assert.equal(formatServer(null), '--');
  assert.equal(serverLabel('KHI'), 'Cloudflare — Karachi (KHI)');
  assert.equal(serverLabel(null), '--');
});

test('summary and CSV include test context, split bufferbloat, server, and never expose the legacy IP', () => {
  const result = {
    ts: Date.UTC(2026, 0, 1, 12, 0, 0),
    duration: '10s',
    connection: { effectiveType: '4g', downlink: 10, rtt: 50 },
    download: 100,
    upload: 50,
    ping: 10,
    pingMin: 8,
    jitter: 2,
    loss: 0,
    bufferbloat: 'C',
    bufferbloatIncrease: 120,
    bufferbloatDown: 'A',
    bufferbloatDownIncrease: 12,
    bufferbloatUp: 'C',
    bufferbloatUpIncrease: 120,
    server: 'KHI',
    ip: '203.0.113.9',
  };
  const summary = buildSummary(result, 'mbps');
  assert.match(summary, /Test duration: 10s per phase/);
  assert.match(summary, /Server: Cloudflare — Karachi \(KHI\)/);
  assert.match(summary, /Bufferbloat: down A \(\+12 ms\), up C \(\+120 ms\)/);
  assert.match(summary, /Network type: 4G \(10 Mbps reported downlink, 50 ms reported RTT\)/);
  assert.doesNotMatch(summary, /203\.0\.113\.9/);
  assert.doesNotMatch(summary, /^IP:/m);

  const csv = buildCsv([result]);
  const [header, row] = csv.split('\n');
  const headerCols = header.split(',');
  const rowCols = row.split(',');
  const valueOf = (column) => rowCols[headerCols.indexOf(column)];
  assert.equal(valueOf('server'), 'Karachi (KHI)');
  assert.equal(valueOf('duration'), '10s');
  assert.equal(valueOf('network_type'), '4g');
  assert.equal(valueOf('reported_downlink_mbps'), '10');
  assert.equal(valueOf('reported_rtt_ms'), '50');
  assert.equal(valueOf('bufferbloat_down_grade'), 'A');
  assert.equal(valueOf('bufferbloat_down_increase_ms'), '12');
  assert.equal(valueOf('bufferbloat_up_grade'), 'C');
  assert.equal(valueOf('bufferbloat_up_increase_ms'), '120');
  assert.doesNotMatch(header, /(^|,)ip(,|$)/);
  assert.doesNotMatch(csv, /203\.0\.113\.9/);
  assert.equal(bufferbloatLabel(result), 'A / C');

  const legacy = { ...result, bufferbloatDown: undefined, bufferbloatUp: undefined, bufferbloat: 'B', bufferbloatIncrease: 45 };
  assert.match(buildSummary(legacy, 'mbps'), /Bufferbloat: B \(\+45 ms under load\)/);
  assert.equal(bufferbloatLabel(legacy), 'B');

  assert.equal(formatSpeed(80, 'mbs'), '10 MB/s');
  assert.equal(toUnit(80, 'mbs'), 10);
  assert.equal(DURATIONS['5s'], 5000);
  assert.equal(DURATIONS['30s'], 30000);
  assert.equal(DEFAULT_DURATION, '10s');
});

test('measureLatency captures the edge colo and does not expose the client IP', async () => {
  const savedFetch = globalThis.fetch;
  const savedPing = { ...CONFIG.ping };
  Object.assign(CONFIG.ping, {
    warmupCount: 1,
    count: 2,
    warmupDelayMs: 0,
    probeDelayMs: 0,
    timeoutMs: 1000,
    warmupTimeoutMs: 1000,
  });
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(new Uint8Array(0), {
      status: 200,
      headers: {
        'server-timing': 'cfL4;desc="?proto=TCP&rtt=15000&min_rtt=14000&rtt_var=1000"',
        'cf-meta-colo': 'KHI',
        'cf-meta-ip': '203.0.113.9',
      },
    });
  };
  try {
    const latency = await measureLatency();
    assert.equal(latency.server, 'KHI');
    assert.equal(calls, 3);
    assert.equal('ip' in latency, false);
    assert.ok(Math.abs(latency.ping - 15) < 1);
  } finally {
    globalThis.fetch = savedFetch;
    Object.assign(CONFIG.ping, savedPing);
  }
});

test('measureDownload scales streams up on fast connections', async () => {
  const savedFetch = globalThis.fetch;
  const savedDownload = { ...CONFIG.download };
  Object.assign(CONFIG.download, {
    streams: 2,
    maxStreams: 4,
    rampMs: 50,
    windowMs: 500,
    sampleMs: 20,
    scaleAfterMs: 100,
    scaleIntervalMs: 100,
    scaleMinRemainingMs: 150,
    streamThresholdMbps: 0.1,
    chunkBytes: 1024,
    maxConsecutiveFailures: 3,
    errorBackoffMs: 20,
  });
  let fetchCalls = 0;
  let liveStreams = 0;
  let maxLiveStreams = 0;
  globalThis.fetch = async (url, { signal } = {}) => {
    fetchCalls += 1;
    liveStreams += 1;
    maxLiveStreams = Math.max(maxLiveStreams, liveStreams);
    const stream = new ReadableStream({
      async start(controller) {
        const chunk = new Uint8Array(64 * 1024);
        try {
          for (let i = 0; i < 8; i += 1) {
            if (signal?.aborted) break;
            await new Promise((resolve) => setTimeout(resolve, 10));
            controller.enqueue(chunk);
          }
          controller.close();
        } catch {
          /* stream closed */
        } finally {
          liveStreams -= 1;
        }
      },
    });
    return new Response(stream, { status: 200 });
  };
  try {
    const result = await measureDownload({ durationMs: 1200 });
    assert.ok(result.mbps > 0);
    assert.ok(fetchCalls > 2, `expected more fetches, got ${fetchCalls}`);
    assert.ok(maxLiveStreams > 2, `expected scaled streams, got ${maxLiveStreams}`);
  } finally {
    globalThis.fetch = savedFetch;
    Object.assign(CONFIG.download, savedDownload);
  }
});

test('latency monitor tags probes with download/upload phases', async () => {
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(new Uint8Array(0), {
      status: 200,
      headers: { 'server-timing': 'cfL4;desc="?proto=TCP&rtt=10000&min_rtt=9000&rtt_var=500"' },
    });
  const monitor = createLatencyMonitor({ intervalMs: 5 });
  try {
    monitor.setPhase('download');
    monitor.start();
    await new Promise((resolve) => setTimeout(resolve, 30));
    monitor.setPhase('upload');
    await new Promise((resolve) => setTimeout(resolve, 30));
    monitor.stop();
    assert.ok(monitor.rtts.length > 0);
    assert.ok(monitor.phases.download.length > 0);
    assert.ok(monitor.phases.upload.length > 0);
    assert.ok(monitor.phases.download.every((rtt) => Math.abs(rtt - 10) < 1));
    assert.ok(monitor.phases.upload.every((rtt) => Math.abs(rtt - 10) < 1));
  } finally {
    monitor.stop();
    globalThis.fetch = savedFetch;
  }
});

test('history delete, import, and summary helpers', () => {
  const store = new Map();
  globalThis.localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, value),
    removeItem: (key) => store.delete(key),
  };
  try {
    store.set(
      CONFIG.storage.historyKey,
      JSON.stringify([
        { ts: 1, download: 10, upload: 4, ping: 20 },
        { ts: 2, download: 20, upload: 8, ping: 40 },
        { ts: 3, download: null, upload: null, ping: null },
      ]),
    );
    assert.deepEqual(summarizeHistory(loadHistory()), {
      count: 3,
      avgDownload: 15,
      avgUpload: 6,
      medianPing: 30,
    });

    const afterDelete = deleteResult(2);
    assert.deepEqual(afterDelete.map((entry) => entry.ts), [1, 3]);

    const result = importHistory([
      { ts: 2, download: 25, upload: 9, ping: 35, ip: '203.0.113.7' },
      { ts: 4, download: 30, upload: 12, ping: 15 },
      { ts: 1, download: 99, upload: 99, ping: 99 },
      { bad: true },
    ]);
    assert.equal(result.added, 2);
    assert.equal(result.total, 4);
    const history = loadHistory();
    assert.deepEqual(history.map((entry) => entry.ts), [1, 2, 3, 4]);
    assert.equal(history.find((entry) => entry.ts === 2).download, 25);
    assert.equal(history.some((entry) => 'ip' in entry), false);
    assert.throws(() => importHistory({ not: 'an array' }), /JSON array/);
    assert.throws(() => importHistory([{ bad: true }]), /No valid results/);
  } finally {
    delete globalThis.localStorage;
  }
});

test('loadHistory strips legacy IP fields and rewrites stored history', () => {
  const store = new Map();
  globalThis.localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, value),
    removeItem: (key) => store.delete(key),
  };
  try {
    store.set(
      CONFIG.storage.historyKey,
      JSON.stringify([
        { ts: 1, ping: 5, ip: '198.51.100.10' },
        { ts: 2, ping: 6, server: 'KHI', ip: '198.51.100.11' },
      ]),
    );
    const history = loadHistory();
    assert.deepEqual(history, [
      { ts: 1, ping: 5 },
      { ts: 2, ping: 6, server: 'KHI' },
    ]);
    const raw = store.get(CONFIG.storage.historyKey);
    assert.doesNotMatch(raw, /198\.51\.100\./);
    assert.doesNotMatch(raw, /"ip"/);

    store.set(CONFIG.storage.historyKey, 'not json');
    assert.deepEqual(loadHistory(), []);
  } finally {
    delete globalThis.localStorage;
  }
});
