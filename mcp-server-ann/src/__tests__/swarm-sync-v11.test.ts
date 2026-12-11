import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ChildProcess, fork } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import nacl from 'tweetnacl';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { multiaddr } from '@multiformats/multiaddr';
import { encodeCompactFetchPayload } from '../sync-buckets.js';
import { serializeA2AMd } from '../a2a-md.js';
import { closeDb, dossierEventId, getDb, insertToolDossier } from '../db.js';
import { computeDossierCid, createSwarmPeerNode, verifyToolDossierEnvelope } from '../p2p.js';
import { pullDossiersFromSwarmDetailed, scheduleCandidatesWithFairShare } from '../swarm-sync.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROVIDER_SCRIPT = path.resolve(__dirname, '../../tests/dossier-provider.mjs');

function makeKeypair() {
  const kp = nacl.sign.keyPair();
  return {
    publicKey: Buffer.from(kp.publicKey).toString('hex'),
    secretKey: kp.secretKey,
  };
}

function makeSignedEvent(params: {
  kp: { publicKey: string; secretKey: Uint8Array };
  target: string;
  samples: number;
  ref?: string;
  env?: string;
  ibs?: number;
  shift?: string;
  timestamp?: number;
}) {
  const kind = (params.ref ? 5 : 4) as 4 | 5;
  const timestamp = params.timestamp ?? Date.now();
  const a2a_md = serializeA2AMd({
    ev: params.ref ? 'CHALLENGE' : 'DOSSIER',
    ref: params.ref,
    target: params.target,
    samples: params.samples,
    env: params.env ?? (params.ref ? 'cursor|model|win32' : 'cursor|model|darwin'),
    ibs: params.ibs ?? (params.ref ? 0.2 : 0.9),
    telem: { calls: 1, ok1: params.ref ? 0 : 1, retries: 0, ctx_tok: 0, lat_ms: 50 },
    hsig: { out: params.ref ? 'REPROMPT_FIX' : 'NEXT_TASK', reprompt: params.ref ? 1 : 0, abort: 0, evict: 0, surv: null },
    delta: params.ref ? { scope: 'win32', shift: params.shift ?? `windows-regression-${params.samples}` } : undefined,
  });
  const cid = computeDossierCid({ kind, related_cid: params.ref ?? null, a2a_md });
  const fields = { kind, related_cid: params.ref ?? null, author_pubkey: params.kp.publicKey, timestamp, cid };
  const id = dossierEventId(fields);
  const sig = Buffer.from(nacl.sign.detached(Buffer.from(id, 'hex'), params.kp.secretKey)).toString('hex');
  return { ...fields, id, sig, a2a_md, expires_at: timestamp + 86_400_000 };
}

describe('M0 + M2 Swarm Sync v1.1 (Manifest, Deduplicated Fetch, Budget, Failover & Mixed Interop)', () => {
  let rootDir: string;
  const children: ChildProcess[] = [];
  const stopHandles: Array<() => Promise<void>> = [];

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ann-m2-sync-'));
    process.env.ANN_IDENTITY_DIR = path.join(rootDir, 'client');
    process.env.ANN_DB_PATH = path.join(rootDir, 'client', 'ledger.sqlite');
    process.env.ANN_BOOTSTRAP_REPLACE_DEFAULTS = 'true';
    process.env.ANN_BOOTSTRAP_NODES = '';
  });

  afterEach(async () => {
    const cleanupStart = performance.now();
    for (const stop of stopHandles.splice(0)) await stop().catch(() => {});
    await Promise.all(
      children.splice(0).map(
        (child) =>
          new Promise<void>((resolve) => {
            if (child.exitCode !== null || child.signalCode !== null) return resolve();
            child.once('exit', () => resolve());
            child.kill();
          })
      )
    );
    await closeDb();
    delete process.env.ANN_IDENTITY_DIR;
    delete process.env.ANN_DB_PATH;
    delete process.env.ANN_BOOTSTRAP_REPLACE_DEFAULTS;
    delete process.env.ANN_BOOTSTRAP_NODES;
    fs.rmSync(rootDir, { recursive: true, force: true });
    console.log('[swarm] cleanup ms', Math.round(performance.now() - cleanupStart));
  });

  async function spawnProvider(name: string, init: Record<string, any>) {
    const peerDir = path.join(rootDir, name);
    fs.mkdirSync(peerDir, { recursive: true });
    const child = fork(PROVIDER_SCRIPT, [], {
      env: { ...process.env, ANN_IDENTITY_DIR: peerDir, ANN_DB_PATH: path.join(peerDir, 'ledger.sqlite') },
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    children.push(child);
    let responseBytes = 0;
    const ready = new Promise<{ address: string; peerId: string }>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => reject(new Error(name + ' exited before ready: ' + (signal ?? code))));
      child.on('message', (msg: any) => {
        if (msg.responseBytes) responseBytes += msg.responseBytes;
        if (msg.address) resolve({ address: msg.address, peerId: msg.peerId });
      });
    });
    child.send(init);
    const info = await ready;
    return { child, ...info, getResponseBytes: () => responseBytes };
  }

  async function createClientNode(peerAddrs: string[]) {
    const created = await createSwarmPeerNode({
      mode: 'light',
      listenAddrs: [],
      bootstrapList: [],
      datastoreDir: null,
      privateKey: await generateKeyPair('Ed25519'),
      enableMdns: false,
      enableUpnp: false,
      enableMicroRelay: false,
      attachPubsubHandlers: false,
      enableAutoSync: false,
      syncThrottleMs: 600_000,
    });
    stopHandles.push(async () => {
      await created.node.stop();
      await created.datastore?.close();
    });
    for (const addr of peerAddrs) {
      await created.node.dial(multiaddr(addr));
    }
    return created.node;
  }

  it('reduces 4-peer 64-overlapping-dossier downlink bytes by >=65% vs v1.0 while recalling 4/4 conflicts', { timeout: 30_000 }, async () => {
    const kp = makeKeypair();
    const target = 'skill:m2-overlap-bench';
    const ts = Date.now();
    const common = Array.from({ length: 64 }, (_, i) => makeSignedEvent({ kp, target, samples: i + 1, timestamp: ts }));
    const conflicts = common.slice(0, 4).map((p, i) =>
      makeSignedEvent({ kp, target, samples: i + 1, ref: p.cid, shift: `win-conflict-${i}`, timestamp: ts })
    );

    const readyStart = performance.now();
    const v10Peers = await Promise.all(
      Array.from({ length: 4 }, (_, i) =>
        spawnProvider(`peer-${i}`, {
          protocolMode: 'both',
          lag: i === 3 ? 20 : 0,
          envelopes: i === 3 ? [...common.slice(0, 60), ...conflicts] : common,
        })
      )
    );
    const clientV10 = await createClientNode(v10Peers.map((p) => p.address));
    const readyMs = performance.now() - readyStart;
    const legacyStart = performance.now();
    const v10Res = await pullDossiersFromSwarmDetailed(
      clientV10,
      { baseTarget: target },
      verifyToolDossierEnvelope,
      { preferV11: false }
    );
    expect(v10Res.accepted).toHaveLength(68);
    expect(v10Res.stats.protocol_v10_peers).toBe(4);
    const v10Ms = performance.now() - legacyStart;
    const v10Bytes = v10Res.stats.response_bytes;

    // Reset client SQLite to cold cache for fair v1.1 comparison
    await closeDb();
    process.env.ANN_DB_PATH = path.join(rootDir, 'client', 'ledger-v11.sqlite');

    // 2. M2 v1.1 across 4 peers (same exact data, cold cache)
    const start = performance.now();
    const v11Res = await pullDossiersFromSwarmDetailed(
      clientV10,
      { baseTarget: target },
      verifyToolDossierEnvelope
    );
    const elapsedMs = performance.now() - start;

    expect(v11Res.complete).toBe(true);
    expect(v11Res.accepted).toHaveLength(68);
    expect(v11Res.stats.protocol_v11_peers).toBe(4);
    expect(v11Res.accepted.filter((a) => a.doc.ev === 'CHALLENGE')).toHaveLength(4);

    // Must achieve >=65% downlink byte reduction vs v1.0 baseline!
    const reduction = 1 - v11Res.stats.response_bytes / v10Bytes;
    expect(reduction).toBeGreaterThanOrEqual(0.65);
    expect(v11Res.stats.duplicate_bodies_avoided).toBeGreaterThanOrEqual(180);
    console.log('[swarm] milliseconds', { readyMs, v10Ms, v11Ms: elapsedMs });
  });

  it('counts escaped UTF-8, repeated CIDs and the complete PUSH wrapper exactly', () => {
    const body = '中文\n"\\'.repeat(40);
    const events = [0, 1, 2].map(i => ({ event_id: String(i), kind: 4 as const, related_cid: null,
      timestamp: i, expires_at: 1e12, signature: 'ab'.repeat(64), author_pubkey: 'cd'.repeat(32), cid: 'ef'.repeat(32) }));
    const wrap = (payload: ReturnType<typeof encodeCompactFetchPayload>) => ({ op: 'PUSH_EVENTS', payload });
    const encode = (maxBytes: number) => encodeCompactFetchPayload({ events, requestedBodyCids: new Set([events[0].cid]),
      bodiesByCid: new Map([[events[0].cid, body]]), maxBytes, wrap });
    const bytes = (page: ReturnType<typeof encode>) => Buffer.byteLength(JSON.stringify(wrap(page)));
    const full = bytes(encode(Infinity));
    expect(encode(full).events).toHaveLength(3);
    expect(encode(full - 1).events).toHaveLength(2);
    for (let budget = 100; budget <= full; budget++) expect(bytes(encode(budget))).toBeLessThanOrEqual(budget);
  });

  it('distinguishes absent providers from an empty response', async () => {
    const client = await createClientNode([]);
    const res = await pullDossiersFromSwarmDetailed(client, { baseTarget: 'skill:absent' }, verifyToolDossierEnvelope, { providerTimeoutMs: 10 });
    expect(res.complete).toBe(false);
    expect(res.partial_reason).toBe('no_providers');
  });

  it('reports a partial query when the sole provider cannot fit the event', async () => {
    const target = 'skill:page-budget';
    const event = makeSignedEvent({ kp: makeKeypair(), target, samples: 1 });
    const peer = await spawnProvider('budget', { protocolMode: 'both', envelopes: [event] });
    const client = await createClientNode([peer.address]);
    const partial = await pullDossiersFromSwarmDetailed(client, { baseTarget: target }, verifyToolDossierEnvelope, { pageBytes: 300 });
    expect(partial.complete).toBe(false);
    expect(partial.continuation?.remaining_event_ids).toEqual([event.id]);
    const full = await pullDossiersFromSwarmDetailed(client, { baseTarget: target }, verifyToolDossierEnvelope);
    expect(full.accepted[0].envelope.sig).toBe(event.sig);
  });

  it('retrieves all 76 unique records across 4 peers (60 common + 4 unique each) and prioritizes CHALLENGE under tight budget', { timeout: 30_000 }, async () => {
    const kp = makeKeypair();
    const target = 'skill:m0-76-unique';
    const ts = Date.now();
    const common = Array.from({ length: 60 }, (_, i) => makeSignedEvent({ kp, target, samples: i + 1, timestamp: ts }));
    const peerEnvelopes = Array.from({ length: 4 }, (_, pIdx) => {
      const unique = Array.from({ length: 4 }, (_, u) =>
        pIdx === 3 && u === 0
          ? makeSignedEvent({
              kp,
              target,
              samples: 100 + pIdx * 10 + u,
              ref: common[0].cid,
              env: 'claude-code|opus|win32',
              shift: 'slow-peer-failure',
              timestamp: ts,
            })
          : makeSignedEvent({
              kp,
              target,
              samples: 100 + pIdx * 10 + u,
              env: pIdx === 2 ? 'antigravity|gemini|linux' : 'cursor|model|darwin',
              timestamp: ts,
            })
      );
      return [...common, ...unique];
    });

    const peers = await Promise.all(
      peerEnvelopes.map((envelopes, i) =>
        spawnProvider(`p76-${i}`, {
          protocolMode: 'both',
          envelopes,
          lag: i === 3 ? 60 : 0,
        })
      )
    );

    // Test 1: Sufficient budget -> all 76 unique events retrieved, including slow peer CHALLENGE
    const client = await createClientNode(peers.map((p) => p.address));
    const full = await pullDossiersFromSwarmDetailed(client, { baseTarget: target }, verifyToolDossierEnvelope);
    expect(full.complete).toBe(true);
    expect(full.accepted).toHaveLength(76);
    expect(full.accepted.some((a) => a.doc.ev === 'CHALLENGE')).toBe(true);
    const db = await getDb();
    expect((await db.get('SELECT COUNT(*) AS n FROM dossier_events')).n).toBe(76);

    // Test 2: Tight budget (maxTotalEvents = 8) on cold cache -> CHALLENGE & minority envs MUST be prioritized first, partial_reason + continuation set
    await closeDb();
    process.env.ANN_DB_PATH = path.join(rootDir, 'client', 'ledger-budget.sqlite');
    const partial = await pullDossiersFromSwarmDetailed(
      client,
      { baseTarget: target },
      verifyToolDossierEnvelope,
      { maxTotalEvents: 8, callerEnv: 'cursor|model|darwin' }
    );
    expect(partial.complete).toBe(false);
    expect(partial.partial_reason).toBe('budget_exhausted');
    expect(partial.accepted).toHaveLength(8);
    expect(partial.accepted.some((a) => a.doc.ev === 'CHALLENGE')).toBe(true);
    expect(partial.accepted.some((a) => a.doc.env.includes('linux'))).toBe(true);
    expect(partial.continuation?.remaining_event_ids.length).toBe(68);
  });

  it('fetches new signature for an already-cached body without re-downloading body, supports failover, and interops with v1.0 peers', { timeout: 30_000 }, async () => {
    const kpA = makeKeypair();
    const kpB = makeKeypair();
    const target = 'skill:m2-interop-failover';
    const ts = Date.now();
    // Exact same body signed by two distinct authors
    const evA = makeSignedEvent({ kp: kpA, target, samples: 1, timestamp: ts });
    const evB = makeSignedEvent({ kp: kpB, target, samples: 1, timestamp: ts + 10 });
    expect(evA.cid).toBe(evB.cid);
    expect(evA.id).not.toBe(evB.id);

    // Pre-insert evA locally so client ALREADY has the verified body for cid!
    await insertToolDossier({
      cid: evA.cid,
      kind: 4,
      ev: 'DOSSIER',
      target,
      base_target: target,
      env: 'cursor|model|darwin',
      harness: 'cursor',
      verdict: 'HIRE',
      ibs: 0.9,
      samples: 1,
      intents: [],
      a2a_md: evA.a2a_md,
      related_cid: null,
      author_pubkey: evA.author_pubkey,
      signature: evA.sig,
      rep_weight: 1.0,
      timestamp: evA.timestamp,
      expires_at: evA.expires_at,
    });

    // Extra unique event held by TWO peers: one peer fails FETCH_EVENTS, alternate succeeds (failover!)
    const evFailover = makeSignedEvent({ kp: kpB, target, samples: 9, env: 'antigravity|gemini|linux', timestamp: ts + 20 });
    // Legacy v1.0 peer holding a unique CHALLENGE
    const evV10Challenge = makeSignedEvent({ kp: kpA, target, samples: 2, ref: evA.cid, shift: 'v10-peer-conflict', timestamp: ts + 30 });

    const pBad = await spawnProvider('p-fail-fetch', {
      protocolMode: 'v1.1',
      envelopes: [evA, evB, evFailover],
      failFetch: true,
    });
    const pGood = await spawnProvider('p-good-v11', {
      protocolMode: 'v1.1',
      envelopes: [evA, evB, evFailover],
    });
    const pLegacy = await spawnProvider('p-legacy-v10', {
      protocolMode: 'v1.0',
      envelopes: [evV10Challenge],
    });

    const client = await createClientNode([pBad.address, pGood.address, pLegacy.address]);
    const res = await pullDossiersFromSwarmDetailed(
      client,
      { baseTarget: target },
      verifyToolDossierEnvelope
    );

    expect(res.stats.protocol_v11_peers).toBe(2);
    expect(res.stats.protocol_v10_peers).toBe(1);
    const ids = res.accepted.map((a) => a.envelope.id);
    // evB (new signer for known body), evFailover (via failover from pGood), and evV10Challenge (from v1.0 peer) all verified!
    expect(ids).toContain(evB.id);
    expect(ids).toContain(evFailover.id);
    expect(ids).toContain(evV10Challenge.id);
    // evA was already known locally so not re-fetched!
    expect(ids).not.toContain(evA.id);
  });

  it('fair-share scheduler interleaves peers and places CHALLENGE & minority env ahead of dominant env', () => {
    const ordered = scheduleCandidatesWithFairShare([
      { eventId: 'p1-d1', cid: 'c1', sizeHint: 200, evHint: 'DOSSIER', envHint: 'cursor|m|darwin', timestamp: 100, providers: ['p1'] },
      { eventId: 'p1-d2', cid: 'c2', sizeHint: 200, evHint: 'DOSSIER', envHint: 'cursor|m|darwin', timestamp: 101, providers: ['p1'] },
      { eventId: 'p1-d3', cid: 'c3', sizeHint: 200, evHint: 'DOSSIER', envHint: 'cursor|m|darwin', timestamp: 102, providers: ['p1'] },
      { eventId: 'p2-minor', cid: 'c4', sizeHint: 200, evHint: 'DOSSIER', envHint: 'agy|g|win32', timestamp: 90, providers: ['p2'] },
      { eventId: 'p3-ch', cid: 'c5', sizeHint: 200, evHint: 'CHALLENGE', envHint: 'cursor|m|win32', timestamp: 80, providers: ['p3'] },
    ]);
    expect(ordered[0].eventId).toBe('p3-ch');
    expect(ordered[1].eventId).toBe('p2-minor');
  });
});
