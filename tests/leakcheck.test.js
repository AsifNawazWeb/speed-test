import test from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeIp,
  classifyCandidates,
  analyzeLeak,
  getPublicIp,
  gatherWebRtcCandidates,
  checkVpnLeak,
} from '../js/leakcheck.js';

const candidate = ({ type, address, protocol = 'udp' }) =>
  `candidate:842163049 1 ${protocol} 1677729535 ${address} 44323 typ ${type} raddr 192.168.1.5 rport 44323 generation 0`;

test('normalizeIp handles brackets, casing and IPv4-mapped IPv6', () => {
  assert.equal(normalizeIp(' 203.0.113.5 '), '203.0.113.5');
  assert.equal(normalizeIp('::ffff:203.0.113.5'), '203.0.113.5');
  assert.equal(normalizeIp('[2001:DB8::1]'), '2001:db8::1');
  assert.equal(normalizeIp('2001:0db8:0000:0000:0000:0000:0000:0001'), '2001:db8::1');
  assert.equal(normalizeIp(''), null);
  assert.equal(normalizeIp(null), null);
});

test('classifyCandidates separates public, mismatched, private and mDNS candidates', () => {
  const result = classifyCandidates(
    [
      candidate({ type: 'srflx', address: '203.0.113.5' }),
      `a=${candidate({ type: 'srflx', address: '198.51.100.7' })}`,
      candidate({ type: 'host', address: '192.168.1.25' }),
      candidate({ type: 'host', address: 'abcdef.local' }),
      candidate({ type: 'host', address: '2001:db8::1' }),
      'not-a-candidate',
    ],
    '203.0.113.5',
  );
  assert.equal(result.totalCandidates, 5);
  assert.deepEqual(result.publicIps, ['203.0.113.5', '198.51.100.7', '2001:db8::1']);
  assert.deepEqual(result.leakedIps, ['198.51.100.7', '2001:db8::1']);
  assert.deepEqual(result.privateHosts, ['192.168.1.25']);
  assert.deepEqual(result.mdnsHosts, ['abcdef.local']);
});

test('analyzeLeak returns clean, leak and inconclusive verdicts', () => {
  const matching = [candidate({ type: 'srflx', address: '203.0.113.5' }), candidate({ type: 'host', address: 'abc.local' })];
  const mismatched = [candidate({ type: 'srflx', address: '198.51.100.7' })];

  const clean = analyzeLeak({ publicIp: '203.0.113.5', candidates: matching });
  assert.equal(clean.status, 'clean');
  assert.equal(clean.reason, 'ip-match');
  assert.deepEqual(clean.leakedIps, []);

  const leak = analyzeLeak({ publicIp: '203.0.113.5', candidates: mismatched });
  assert.equal(leak.status, 'leak');
  assert.equal(leak.reason, 'ip-mismatch');
  assert.deepEqual(leak.leakedIps, ['198.51.100.7']);

  const mapped = analyzeLeak({
    publicIp: '203.0.113.5',
    candidates: [candidate({ type: 'srflx', address: '::ffff:203.0.113.5' })],
  });
  assert.equal(mapped.status, 'clean');

  const ipv6Mismatch = analyzeLeak({
    publicIp: '203.0.113.5',
    candidates: [candidate({ type: 'srflx', address: '2001:db8::1' })],
  });
  assert.equal(ipv6Mismatch.status, 'leak');

  const noCandidates = analyzeLeak({ publicIp: '203.0.113.5', candidates: [] });
  assert.equal(noCandidates.status, 'inconclusive');
  assert.equal(noCandidates.reason, 'no-public-candidates');

  const timedOut = analyzeLeak({ publicIp: '203.0.113.5', candidates: [], timedOut: true });
  assert.equal(timedOut.reason, 'webrtc-timeout');

  const unsupported = analyzeLeak({ publicIp: '203.0.113.5', webrtcSupported: false });
  assert.equal(unsupported.reason, 'webrtc-unsupported');

  const failed = analyzeLeak({ publicIp: '203.0.113.5', webrtcError: 'boom' });
  assert.equal(failed.reason, 'webrtc-failed');
  assert.equal(failed.message, 'boom');

  const noIp = analyzeLeak({ publicIp: null, candidates: matching });
  assert.equal(noIp.reason, 'public-ip-unavailable');
});

test('getPublicIp reads cf-meta-ip and surfaces failures', async () => {
  const savedFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () =>
      new Response(new Uint8Array(0), { status: 200, headers: { 'cf-meta-ip': '203.0.113.5' } });
    assert.equal(await getPublicIp(), '203.0.113.5');

    globalThis.fetch = async () => new Response(new Uint8Array(0), { status: 200, headers: {} });
    await assert.rejects(getPublicIp(), /Public IP header unavailable/);

    globalThis.fetch = async () => new Response(new Uint8Array(0), { status: 403 });
    await assert.rejects(getPublicIp(), /HTTP 403/);
  } finally {
    globalThis.fetch = savedFetch;
  }
});

test('gatherWebRtcCandidates handles success, timeout and unsupported browsers', async () => {
  const savedRtc = globalThis.RTCPeerConnection;
  try {
    class FakePeer {
      constructor(config) {
        this.config = config;
        this.iceGatheringState = 'new';
        this.closed = false;
      }
      createDataChannel() {}
      async createOffer() {
        return { type: 'offer', sdp: 'v=0' };
      }
      async setLocalDescription() {
        this.iceGatheringState = 'gathering';
        queueMicrotask(() => {
          this.onicecandidate?.({ candidate: { candidate: candidate({ type: 'srflx', address: '203.0.113.5' }) } });
          this.onicecandidate?.({ candidate: null });
        });
      }
      close() {
        this.closed = true;
        this.iceGatheringState = 'closed';
      }
    }
    globalThis.RTCPeerConnection = FakePeer;
    const ok = await gatherWebRtcCandidates({ timeoutMs: 500, iceServers: [] });
    assert.equal(ok.supported, true);
    assert.equal(ok.timedOut, false);
    assert.equal(ok.error, null);
    assert.equal(ok.candidates.length, 1);
    assert.match(ok.candidates[0], /typ srflx/);

    class HangingPeer extends FakePeer {
      async setLocalDescription() {
        this.iceGatheringState = 'gathering';
      }
    }
    globalThis.RTCPeerConnection = HangingPeer;
    const timedOut = await gatherWebRtcCandidates({ timeoutMs: 30, iceServers: [] });
    assert.equal(timedOut.supported, true);
    assert.equal(timedOut.timedOut, true);
    assert.deepEqual(timedOut.candidates, []);

    class FailingPeer extends FakePeer {
      async createOffer() {
        throw new Error('offer failed');
      }
    }
    globalThis.RTCPeerConnection = FailingPeer;
    const failed = await gatherWebRtcCandidates({ timeoutMs: 500, iceServers: [] });
    assert.equal(failed.error, 'offer failed');

    delete globalThis.RTCPeerConnection;
    const unsupported = await gatherWebRtcCandidates({ timeoutMs: 100, iceServers: [] });
    assert.deepEqual(unsupported, { supported: false, candidates: [], timedOut: false, error: null });
  } finally {
    if (savedRtc === undefined) delete globalThis.RTCPeerConnection;
    else globalThis.RTCPeerConnection = savedRtc;
  }
});

test('checkVpnLeak combines public IP and WebRTC results', async () => {
  const clean = await checkVpnLeak({
    getPublicIpFn: async () => '203.0.113.5',
    gatherCandidatesFn: async () => ({
      supported: true,
      candidates: [candidate({ type: 'srflx', address: '203.0.113.5' })],
      timedOut: false,
      error: null,
    }),
  });
  assert.equal(clean.status, 'clean');
  assert.equal(clean.publicIp, '203.0.113.5');

  const leak = await checkVpnLeak({
    getPublicIpFn: async () => '203.0.113.5',
    gatherCandidatesFn: async () => ({
      supported: true,
      candidates: [candidate({ type: 'srflx', address: '198.51.100.7' })],
      timedOut: false,
      error: null,
    }),
  });
  assert.equal(leak.status, 'leak');
  assert.deepEqual(leak.leakedIps, ['198.51.100.7']);

  const ipFailure = await checkVpnLeak({
    getPublicIpFn: async () => {
      throw new Error('timeout');
    },
    gatherCandidatesFn: async () => ({
      supported: true,
      candidates: [candidate({ type: 'srflx', address: '203.0.113.5' })],
      timedOut: false,
      error: null,
    }),
  });
  assert.equal(ipFailure.status, 'error');
  assert.equal(ipFailure.reason, 'public-ip-failed');
  assert.equal(ipFailure.message, 'timeout');

  const rtcFailure = await checkVpnLeak({
    getPublicIpFn: async () => '203.0.113.5',
    gatherCandidatesFn: async () => {
      throw new Error('rtc failed');
    },
  });
  assert.equal(rtcFailure.status, 'inconclusive');
  assert.equal(rtcFailure.reason, 'webrtc-failed');
});
