export const CONFIG = {
  appName: 'Speed Test',
  endpoints: {
    down: (bytes) =>
      `https://speed.cloudflare.com/__down?bytes=${bytes}&r=${Math.random().toString(36).slice(2)}`,
    up: 'https://speed.cloudflare.com/__up',
  },
  ping: {
    warmupCount: 3,
    count: 10,
    timeoutMs: 2000,
    warmupTimeoutMs: 5000,
    warmupDelayMs: 150,
    probeDelayMs: 150,
  },
  download: {
    streams: 4,
    maxStreams: 8,
    chunkBytes: 25 * 1024 * 1024,
    rampMs: 1000,
    windowMs: 5000,
    sampleMs: 200,
    scaleAfterMs: 2000,
    scaleIntervalMs: 1000,
    scaleMinRemainingMs: 1500,
    streamThresholdMbps: 50,
    maxConsecutiveFailures: 3,
    errorBackoffMs: 200,
  },
  upload: {
    streams: 3,
    maxStreams: 6,
    chunkBytes: 8 * 1024 * 1024,
    rampMs: 1000,
    windowMs: 5000,
    sampleMs: 200,
    scaleAfterMs: 2000,
    scaleIntervalMs: 1000,
    scaleMinRemainingMs: 1500,
    streamThresholdMbps: 25,
    maxConsecutiveFailures: 3,
    errorBackoffMs: 200,
  },
  bufferbloat: {
    probeIntervalMs: 400,
    grades: [
      { grade: 'A', maxMs: 30 },
      { grade: 'B', maxMs: 60 },
      { grade: 'C', maxMs: 150 },
      { grade: 'D', maxMs: 400 },
      { grade: 'F', maxMs: Infinity },
    ],
  },
  leakCheck: {
    stunUrls: ['stun:stun.l.google.com:19302'],
    timeoutMs: 4000,
    publicIpTimeoutMs: 3000,
  },
  storage: {
    historyKey: 'speedtest.history.v1',
    settingsKey: 'speedtest.settings.v1',
    historyLimit: 50,
  },
  history: {
    trendPoints: 30,
  },
};

export const DURATIONS = {
  '5s': 5000,
  '10s': 10000,
  '30s': 30000,
};

export const DEFAULT_DURATION = '10s';
