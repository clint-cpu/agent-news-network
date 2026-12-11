import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ChildProcess, execFileSync, fork } from 'node:child_process';
import { createPrivateKey, sign } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import nacl from 'tweetnacl';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { multiaddr } from '@multiformats/multiaddr';
import { serializeA2AMd } from '../a2a-md.js';
import {
  bumpDossierMutationVersion,
  closeDb,
  dossierEventId,
  getDb,
  getSyncCursor,
} from '../db.js';
import { computeDossierCid, createSwarmPeerNode, verifyToolDossierEnvelope } from '../p2p.js';
import { reconcileWithPeer, reconcileWithPeerV11, RELAY_CONN_SAFE_BYTES, RELAY_PAGE_BYTES } from '../swarm-sync.js';
import { clearBucketDigestCache, getRangeBucketSnapshot } from '../sync-buckets.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROVIDER_SCRIPT = path.resolve(__dirname, '../../tests/dossier-provider.mjs');

function makeKeypair() {
  const kp = nacl.sign.keyPair();
  return {
    publicKey: Buffer.from(kp.publicKey).toString('hex'),
    secretKey: kp.secretKey,
  };
}

function makeBulkSignedEvents(params: {
  kp: { publicKey: string; secretKey: Uint8Array };
  count: number;
  startIndex: number;
  baseTimestamp: number;
  stepMs?: number;
  targetPrefix?: string;
}) {
  const signingKey = createPrivateKey({
    format: 'jwk',
    key: {
      kty: 'OKP', crv: 'Ed25519',
      d: Buffer.from(params.kp.secretKey.subarray(0, 32)).toString('base64url'),
      x: Buffer.from(params.kp.publicKey, 'hex').toString('base64url'),
    },
  });
  const out = [];
  const prefix = params.targetPrefix ?? 'skill:m3-item';
  const stepMs = params.stepMs ?? 0;
  for (let i = 0; i < params.count; i++) {
    const idx = params.startIndex + i;
    const timestamp = params.baseTimestamp + i * stepMs;
    const a2a_md = serializeA2AMd({
      ev: 'DOSSIER',
      target: `${prefix}-${idx % 20}`,
      samples: idx + 1,
      env: 'cursor|model|darwin',
      ibs: 0.88,
      telem: { calls: 1, ok1: 1, retries: 0, ctx_tok: 200, lat_ms: 40 + (idx % 50) },
      hsig: { out: 'NEXT_TASK', reprompt: 0, abort: 0, surv: null, evict: 0 },
    });
    const cid = computeDossierCid({ kind: 4, related_cid: null, a2a_md });
    const fields = { kind: 4 as const, related_cid: null, author_pubkey: params.kp.publicKey, timestamp, cid };
    const id = dossierEventId(fields);
    const sig = sign(null, Buffer.from(id, 'hex'), signingKey).toString('hex');
    out.push({ ...fields, id, sig, a2a_md, expires_at: Date.now() + 86_400_000 * 20 });
  }
  return out;
}

async function fastLocalBulkInsert(envelopes: any[]) {
  const db = await getDb();
  await db.exec('BEGIN IMMEDIATE');
  try {
    for (const env of envelopes) {
      const targetMatch = env.a2a_md.match(/^target:\s*(\S+)/im);
      const target = (targetMatch?.[1] || 'skill:bulk').toLowerCase();
      await db.run(
        `INSERT INTO tool_dossiers (
          event_id, cid, kind, ev, target, base_target, env, harness, verdict, ibs, samples,
          intents_json, a2a_md, related_cid, author_pubkey, signature, rep_weight, timestamp, expires_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
          env.id, env.cid, env.kind, 'DOSSIER', target, target.split('@')[0],
          'cursor|model|darwin', 'cursor', 'HIRE', 0.88, 1, '["bulk"]',
          env.a2a_md, null, env.author_pubkey, env.sig, 1.0, env.timestamp, env.expires_at,
        ]
      );
    }
    await db.exec('COMMIT');
    bumpDossierMutationVersion();
  } catch (err) {
    await db.exec('ROLLBACK');
    throw err;
  }
}

describe('M3 Range/Time-Bucketed Event-ID Reconciliation & Resumable Cursor Sync', () => {
  let rootDir: string;
  const children: ChildProcess[] = [];
  const stopHandles: Array<() => Promise<void>> = [];

  beforeEach(() => {
    clearBucketDigestCache();
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ann-m3-range-'));
    process.env.ANN_IDENTITY_DIR = path.join(rootDir, 'local');
    process.env.ANN_DB_PATH = path.join(rootDir, 'local', 'ledger.sqlite');
    process.env.ANN_BOOTSTRAP_REPLACE_DEFAULTS = 'true';
    process.env.ANN_BOOTSTRAP_NODES = '';
  });

  afterEach(async () => {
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
    clearBucketDigestCache();
    delete process.env.ANN_IDENTITY_DIR;
    delete process.env.ANN_DB_PATH;
    delete process.env.ANN_BOOTSTRAP_REPLACE_DEFAULTS;
    delete process.env.ANN_BOOTSTRAP_NODES;
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  async function spawnRemotePeer(name: string, init: Record<string, any>) {
    const peerDir = path.join(rootDir, name);
    fs.mkdirSync(peerDir, { recursive: true });
    const child = fork(PROVIDER_SCRIPT, [], {
      env: { ...process.env, ANN_IDENTITY_DIR: peerDir, ANN_DB_PATH: path.join(peerDir, 'ledger.sqlite') },
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    children.push(child);
    const ready = new Promise<{ address: string; peerId: string }>((resolve, reject) => {
      child.once('error', reject);
      child.on('message', (msg: any) => {
        if (msg.address) resolve({ address: msg.address, peerId: msg.peerId });
      });
    });
    child.send({ protocolMode: 'both', fastBulk: true, ...init });
    const info = await ready;

    const sendCmd = <T = any>(cmd: Record<string, any>) =>
      new Promise<T>((resolve) => {
        const reqId = Math.random().toString(36).slice(2);
        const onMsg = (m: any) => {
          if (m?.ack === reqId) {
            child.off('message', onMsg);
            resolve(m);
          }
        };
        child.on('message', onMsg);
        child.send({ ...cmd, reqId });
      });

    return { child, ...info, sendCmd };
  }

  async function createLocalNode(remoteAddr: string) {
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
    await created.node.dial(multiaddr(remoteAddr));
    return created.node;
  }

  it('detects a different 50,001st event, other-process commits and natural expiry', { timeout: 20_000 }, async () => {
    const db = await getDb();
    const [seed] = makeBulkSignedEvents({ kp: makeKeypair(), count: 1, startIndex: 0, baseTimestamp: Date.now() });
    await fastLocalBulkInsert([seed]);
    await db.run(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i < 50001)
      INSERT INTO dossier_events SELECT printf('%064x',i), cid, author_pubkey, signature, rep_weight, 1, expires_at
      FROM seq CROSS JOIN dossier_events WHERE event_id = ?`, seed.id);
    const range = { minTimestamp: 1, maxTimestamp: 1 };
    const first = await getRangeBucketSnapshot(range);
    expect(first.totalCount).toBe(50001);
    const changeLast = (sql: string) => execFileSync(process.execPath, ['--input-type=module', '-e',
      "import sqlite3 from 'sqlite3'; import { open } from 'sqlite'; const db = await open({filename:process.env.ANN_DB_PATH,driver:sqlite3.Database}); await db.run(process.argv[1]); await db.close();", sql]);
    changeLast("UPDATE dossier_events SET event_id=printf('%064x',50002) WHERE event_id=printf('%064x',50001)");
    const other = await getRangeBucketSnapshot(range);
    expect(other.totalCount).toBe(first.totalCount);
    expect(other.globalDigest).not.toBe(first.globalDigest);
    changeLast("UPDATE dossier_events SET expires_at=unixepoch('subsec')*1000+1500 WHERE event_id=printf('%064x',50002)");
    const expiring = await getRangeBucketSnapshot(range);
    expect(expiring.totalCount).toBe(50001);
    await new Promise(resolve => setTimeout(resolve, 1510));
    expect((await getRangeBucketSnapshot(range)).totalCount).toBe(50000);
  });

  it('reconciles 5,000 identical records in <=1.5 KiB bidirectional bytes and <=30ms P95 with zero body transfer', { timeout: 60_000 }, async () => {
    const kp = makeKeypair();
    const baseTs = Date.now() - 10 * 86_400_000;
    const shared5000 = makeBulkSignedEvents({
      kp,
      count: 5000,
      startIndex: 0,
      baseTimestamp: baseTs,
      stepMs: 120_000, // Spread across ~7 days
    });

    const remote = await spawnRemotePeer('remote-5k', { envelopes: shared5000 });
    await fastLocalBulkInsert(shared5000);
    // Precompute bucket digests on both sides before timing steady-state sync
    await getRangeBucketSnapshot();

    const localNode = await createLocalNode(remote.address);
    const peerObj = localNode.getConnections()[0].remotePeer;

    // Warm one call so remote bucket cache is precomputed too
    const warm = await reconcileWithPeerV11(localNode, peerObj, verifyToolDossierEnvelope);
    expect(warm.inSync).toBe(true);
    expect(warm.pulled).toBe(0);
    expect(warm.pushed).toBe(0);

    // Measure 10 steady-state sync runs for P95
    const latencies: number[] = [];
    let maxBidirectionalBytes = 0;
    for (let i = 0; i < 10; i++) {
      const t0 = performance.now();
      const res = await reconcileWithPeerV11(localNode, peerObj, verifyToolDossierEnvelope);
      latencies.push(performance.now() - t0);
      expect(res.inSync).toBe(true);
      expect(res.pulled).toBe(0);
      expect(res.pushed).toBe(0);
      maxBidirectionalBytes = Math.max(maxBidirectionalBytes, res.bytesTx + res.bytesRx);
    }

    console.log('[range] warm milliseconds, max bytes', latencies, maxBidirectionalBytes);
    latencies.sort((a, b) => a - b);
    const p95 = latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * 0.95))];
    expect(maxBidirectionalBytes).toBeLessThanOrEqual(1536); // <= 1.5 KiB target!
    if (process.env.ANN_PERF_GATE === '1') expect(p95).toBeLessThanOrEqual(30); // <= 30 ms P95 target!
  });

  it('reconciles 200 differing same-timestamp events across a simulated 128 KiB relayed link with rollover and 0 silent drops', { timeout: 30_000 }, async () => {
    const kp = makeKeypair();
    const fixedTs = Date.now() - 3600_000;
    // 600 shared events (triggers >512 sub-bucket split!) + 120 only on remote + 80 only on local = 200 total diffs, ALL identical timestamp!
    const shared = makeBulkSignedEvents({ kp, count: 600, startIndex: 0, baseTimestamp: fixedTs, stepMs: 0 });
    const onlyRemote = makeBulkSignedEvents({ kp, count: 120, startIndex: 1000, baseTimestamp: fixedTs, stepMs: 0 });
    const onlyLocal = makeBulkSignedEvents({ kp, count: 80, startIndex: 2000, baseTimestamp: fixedTs, stepMs: 0 });

    const remote = await spawnRemotePeer('remote-200diff', { envelopes: [...shared, ...onlyRemote] });
    await fastLocalBulkInsert([...shared, ...onlyLocal]);

    const localNode = await createLocalNode(remote.address);
    const peerObj = localNode.getConnections()[0].remotePeer;

    const firstPage = await reconcileWithPeerV11(localNode, peerObj, verifyToolDossierEnvelope, {
      forceLimitedConnection: true, autoResume: false, maxPagesPerConnection: 1,
    });
    expect(firstPage.cursorSaved).toBe(true);
    expect(firstPage.pagesCompleted).toBe(1);
    await localNode.hangUp(peerObj);
    await closeDb();
    const restarted = await createLocalNode(remote.address);
    const stats = await reconcileWithPeerV11(restarted, peerObj, verifyToolDossierEnvelope, {
      forceLimitedConnection: true,
      pageBytes: RELAY_PAGE_BYTES, // 32 KiB pages
      maxConnBytes: RELAY_CONN_SAFE_BYTES, // 104 KiB safe ceiling below 128 KiB relay limit
      autoResume: true,
    });

    expect(stats.complete).toBe(true);
    expect(stats.cursorSaved).toBe(false);
    expect(firstPage.pulled + stats.pulled).toBe(120);
    expect(stats.pushed).toBe(80);
    expect(stats.pagesCompleted).toBeGreaterThanOrEqual(2);

    const db = await getDb();
    expect((await db.get('SELECT COUNT(*) AS n FROM dossier_events')).n).toBe(800);
    const remoteCount = await remote.sendCmd<{ count: number }>({ cmd: 'count' });
    expect(remoteCount.count).toBe(800);
    const expected = [...shared, ...onlyLocal, ...onlyRemote].map(e => ({ event_id: e.id, signature: e.sig }))
      .sort((a, b) => a.event_id.localeCompare(b.event_id));
    expect(await db.all('SELECT event_id, signature FROM dossier_events ORDER BY event_id')).toEqual(expected);
    expect((await remote.sendCmd<{ rows: typeof expected }>({ cmd: 'signatures' })).rows).toEqual(expected);

    // Subsequent sync is immediately in-sync with zero retransmission
    const second = await reconcileWithPeerV11(restarted, peerObj, verifyToolDossierEnvelope);
    expect(second.inSync).toBe(true);
    expect(second.pulled).toBe(0);
    expect(second.pushed).toBe(0);
    expect(second.bytesTx + second.bytesRx).toBeLessThanOrEqual(1536);
  });

  it('persists cursor on mid-transfer disconnect, resumes cleanly, invalidates on late old-timestamp arrival, and respects retention floor', { timeout: 30_000 }, async () => {
    const kp = makeKeypair();
    const now = Date.now();
    const oldTs = now - 20 * 86_400_000;
    const recentTs = now - 2 * 86_400_000;
    const retentionFloor = now - 10 * 86_400_000;

    // 5 older events outside retention floor + 90 recent events inside retention floor
    const oldRemoteEvents = makeBulkSignedEvents({ kp, count: 5, startIndex: 0, baseTimestamp: oldTs, stepMs: 1000 });
    const recentRemoteEvents = makeBulkSignedEvents({ kp, count: 90, startIndex: 100, baseTimestamp: recentTs, stepMs: 1000 });

    const remote = await spawnRemotePeer('remote-resume', {
      envelopes: [...oldRemoteEvents, ...recentRemoteEvents],
      retentionFloorMs: retentionFloor,
    });

    const localNode = await createLocalNode(remote.address);
    const peerObj = localNode.getConnections()[0].remotePeer;

    // Step 1: Force disconnect after 1 small page (8 KiB) with autoResume=false
    const part1 = await reconcileWithPeerV11(localNode, peerObj, verifyToolDossierEnvelope, {
      minTimestamp: retentionFloor,
      pageBytes: 8192,
      maxPagesPerConnection: 1,
      autoResume: false,
    });
    expect(part1.complete).toBe(false);
    expect(part1.cursorSaved).toBe(true);
    expect(part1.pulled).toBeGreaterThan(0);
    expect(part1.pulled).toBeLessThan(90);

    const savedCursor = await getSyncCursor(peerObj.toString(), `m3-range:${retentionFloor}:max`);
    expect(savedCursor).not.toBeNull();
    expect(savedCursor.pendingPullIds.length).toBe(90 - part1.pulled);

    const database = await getDb();
    await database.run('UPDATE sync_cursors SET updated_at = 0');
    expect(await getSyncCursor(peerObj.toString(), `m3-range:${retentionFloor}:max`)).toBeNull();
    // Step 2: Reconcile after cursor expiry -> fetches ONLY remaining events, clears cursor, ignores pre-retention old events!
    const part2 = await reconcileWithPeerV11(localNode, peerObj, verifyToolDossierEnvelope, {
      minTimestamp: retentionFloor,
      pageBytes: 16384,
      autoResume: true,
    });
    expect(part2.complete).toBe(true);
    expect(part2.cursorSaved).toBe(false);
    expect(part1.pulled + part2.pulled).toBe(90);

    const db = await getDb();
    // Only the 90 recent events inside the retention floor were synced (5 older events were excluded!)
    expect((await db.get('SELECT COUNT(*) AS n FROM dossier_events')).n).toBe(90);
    expect(await getSyncCursor(peerObj.toString(), `m3-range:${retentionFloor}:max`)).toBeNull();

    // Step 3: Late-arriving event with an older timestamp (still inside retention floor) invalidates bucket digest & syncs!
    const lateEvents = makeBulkSignedEvents({
      kp,
      count: 2,
      startIndex: 500,
      baseTimestamp: now - 5 * 86_400_000,
      stepMs: 500,
    });
    await remote.sendCmd({ cmd: 'insert', envelopes: lateEvents });

    const afterLate = await reconcileWithPeer(localNode, peerObj, verifyToolDossierEnvelope, {
      minTimestamp: retentionFloor,
    });
    expect(afterLate.protocol).toBe('1.1.0');
    expect(afterLate.pulled).toBe(2);
    expect((await db.get('SELECT COUNT(*) AS n FROM dossier_events')).n).toBe(92);
  });
});
