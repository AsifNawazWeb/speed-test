import { CONFIG } from './config.js';

export const normalizeIp = (ip) => {
  if (!ip) return null;
  let value = String(ip).trim();
  if (!value) return null;
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1);
  value = value.toLowerCase();
  if (value.startsWith('::ffff:') && value.includes('.')) {
    value = value.slice(7);
  }
  if (value.includes(':')) {
    try {
      value = new URL(`http://[${value}]/`).hostname.replace(/^\[|\]$/g, '');
    } catch {
      /* keep the original value if it is not a valid IPv6 address */
    }
  }
  return value || null;
};

const isPrivateIp = (value) => {
  const ip = normalizeIp(value);
  if (!ip) return false;
  if (ip.includes('.')) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
    const [a, b] = parts;
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254)
    );
  }
  return ip === '::1' || ip.startsWith('fe80:') || ip.startsWith('fc') || ip.startsWith('fd');
};

export function classifyCandidates(candidates = [], publicIp = null) {
  const publicKey = normalizeIp(publicIp);
  const publicIps = new Set();
  const leakedIps = new Set();
  const privateHosts = new Set();
  const mdnsHosts = new Set();
  let totalCandidates = 0;

  for (const value of candidates) {
    if (typeof value !== 'string') continue;
    const line = value.trim().replace(/^a=/i, '');
    if (!line.startsWith('candidate:')) continue;
    const match = /^candidate:\S+\s+\d+\s+\S+\s+\d+\s+(\S+)\s+\d+\s+typ\s+(\S+)/.exec(line);
    if (!match) continue;
    totalCandidates += 1;
    const rawAddress = match[1];
    const type = match[2].toLowerCase();

    if (type === 'host') {
      if (rawAddress.toLowerCase().endsWith('.local')) {
        mdnsHosts.add(rawAddress.toLowerCase());
      } else if (isPrivateIp(rawAddress)) {
        privateHosts.add(normalizeIp(rawAddress));
      } else {
        const hostIp = normalizeIp(rawAddress);
        if (hostIp) {
          publicIps.add(hostIp);
          if (publicKey && hostIp !== publicKey) leakedIps.add(hostIp);
        }
      }
      continue;
    }

    const ip = normalizeIp(rawAddress);
    if (!ip) continue;
    publicIps.add(ip);
    if (publicKey && ip !== publicKey) leakedIps.add(ip);
  }

  return {
    totalCandidates,
    publicIps: [...publicIps],
    leakedIps: [...leakedIps],
    privateHosts: [...privateHosts],
    mdnsHosts: [...mdnsHosts],
  };
}

export function analyzeLeak({
  publicIp = null,
  candidates = [],
  webrtcSupported = true,
  webrtcError = null,
  timedOut = false,
} = {}) {
  const normalizedPublicIp = normalizeIp(publicIp);
  const classified = classifyCandidates(candidates, normalizedPublicIp);
  const base = {
    publicIp: normalizedPublicIp,
    ...classified,
    timedOut: Boolean(timedOut),
  };

  if (webrtcError) {
    return { ...base, status: 'inconclusive', reason: 'webrtc-failed', message: webrtcError };
  }
  if (!webrtcSupported) {
    return { ...base, status: 'inconclusive', reason: 'webrtc-unsupported' };
  }
  if (!normalizedPublicIp) {
    return { ...base, status: 'inconclusive', reason: 'public-ip-unavailable' };
  }
  if (!classified.publicIps.length) {
    return {
      ...base,
      status: 'inconclusive',
      reason: timedOut ? 'webrtc-timeout' : 'no-public-candidates',
    };
  }
  if (classified.leakedIps.length) {
    return { ...base, status: 'leak', reason: 'ip-mismatch' };
  }
  return { ...base, status: 'clean', reason: 'ip-match' };
}

export async function getPublicIp({ timeoutMs = CONFIG.leakCheck.publicIpTimeoutMs } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new DOMException('Timeout', 'TimeoutError'));
  }, timeoutMs);
  try {
    const response = await fetch(CONFIG.endpoints.down(0), { cache: 'no-store', signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const ip = response.headers.get('cf-meta-ip');
    await response.arrayBuffer();
    if (!ip) throw new Error('Public IP header unavailable');
    return ip;
  } finally {
    clearTimeout(timer);
  }
}

export async function gatherWebRtcCandidates({
  iceServers = CONFIG.leakCheck.stunUrls.map((urls) => ({ urls })),
  timeoutMs = CONFIG.leakCheck.timeoutMs,
} = {}) {
  if (typeof RTCPeerConnection === 'undefined') {
    return { supported: false, candidates: [], timedOut: false, error: null };
  }

  const pc = new RTCPeerConnection({ iceServers });
  const candidates = [];

  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let timedOut = false;
    let error = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        pc.close();
      } catch {
        /* already closed */
      }
      resolve({ supported: true, candidates, timedOut, error });
    };

    timer = setTimeout(() => {
      timedOut = true;
      finish();
    }, timeoutMs);

    pc.onicecandidate = (event) => {
      if (event.candidate?.candidate) {
        candidates.push(event.candidate.candidate);
      } else if (!event.candidate) {
        finish();
      }
    };
    pc.onicegatheringstatechange = () => {
      if (pc.iceGatheringState === 'complete') finish();
    };

    try {
      pc.createDataChannel('leak-check');
      pc.createOffer()
        .then((offer) => pc.setLocalDescription(offer))
        .then(() => {
          if (pc.iceGatheringState === 'complete') finish();
        })
        .catch((caught) => {
          error = caught?.message || 'WebRTC offer failed';
          finish();
        });
    } catch (caught) {
      error = caught?.message || 'WebRTC setup failed';
      finish();
    }
  });
}

export async function checkVpnLeak({
  getPublicIpFn = getPublicIp,
  gatherCandidatesFn = gatherWebRtcCandidates,
} = {}) {
  const [ipResult, rtcResult] = await Promise.allSettled([getPublicIpFn(), gatherCandidatesFn()]);
  const rtc =
    rtcResult.status === 'fulfilled'
      ? rtcResult.value
      : {
          supported: true,
          candidates: [],
          timedOut: false,
          error: rtcResult.reason?.message || 'WebRTC failed',
        };

  const analysis = analyzeLeak({
    publicIp: ipResult.status === 'fulfilled' ? ipResult.value : null,
    candidates: rtc.candidates,
    webrtcSupported: rtc.supported,
    webrtcError: rtc.error,
    timedOut: rtc.timedOut,
  });

  if (ipResult.status === 'rejected') {
    return {
      ...analysis,
      status: 'error',
      reason: 'public-ip-failed',
      message: ipResult.reason?.message || 'Could not determine public IP',
    };
  }
  return analysis;
}
