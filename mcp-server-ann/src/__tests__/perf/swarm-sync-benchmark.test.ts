import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ChildProcess, fork } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import nacl from 'tweetnacl';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { multiaddr } from '@multiformats/multiaddr';
import { serializeA2AMd } from '../../a2a-md.js';
import { closeDb, dossierEventId } from '../../db.js';
import { computeDossierCid, createSwarmPeerNode, verifyToolDossierEnvelope } from '../../p2p.js';
import { pullDossiersFromSwarmDetailed } from '../../swarm-sync.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROVIDER_SCRIPT = path.resolve(__dirname, '../../../tests/dossier-provider.mjs');

function makeEvent(kp: { publicKey: string; secretKey: Uint8Array }, target: string, samples: number, ref?: string, ts = Date.now()) {
  const kind = (ref ? 5 : 4) as 4 | 5;
  const a2a_md = serializeA2AMd({
    ev: ref ? 'CHALLENGE' : 'DOSSIER',
    ref,
    target,
    samples,
    env: ref ? 'cursor|model|win32' : 'cursor|model|darwin',
    ibs: ref ? 0.2 : 0.9,
    telem: { calls: 1, ok1: ref ? 0 : 1, retries: 0, ctx_tok: 0, lat_ms: 50 },
    hsig: { out: ref ? 'REPROMPT_FIX' : 'NEXT_TASK', reprompt: ref ? 1 : 0, abort: 0, evict: 0, surv: null },
    delta: ref ? { scope: 'win32', shift: `windows-regression-${samples}` } : undefined,
  });
  const cid = computeDossierCid({ kind, related_cid: ref ?? null, a2a_md });
  const fields = { kind, related_cid: ref ?? null, author_pubkey: kp.publicKey, timestamp: ts, cid };
  const id = dossierEventId(fields);
  const sig = Buffer.from(nacl.sign.detached(Buffer.from(id, 'hex'), kp.secretKey)).toString('hex');
  return { ...fields, id, sig, a2a_md, expires_at: ts + 86_400_000 };
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * p));
  return Math.round(sorted[idx]);
}

describe('Swarm Sync v1.1 Performance Benchmarks (4-Peer Loopback)', () => {
  let rootDir: string;
  const children: ChildProcess[] = [];
  const stopHandles: Array<() => Promise<void>> = [];

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ann-perf-swarm-'));
    process.env.ANN_IDENTITY_DIR = path.join(rootDir, 'client');
    process.env.ANN_DB_PATH = path.join(rootDir, 'client', 'ledger.sqlite');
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
    delete process.env.ANN_IDENTITY_DIR;
    delete process.env.ANN_DB_PATH;
    delete process.env.ANN_BOOTSTRAP_REPLACE_DEFAULTS;
    delete process.env.ANN_BOOTSTRAP_NODES;
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('meets 4-peer loopback P95 <= 250ms and >=65% downlink reduction across repeated cold-cache trials', { timeout: 30_000 }, async () => {
    const rawKp = nacl.sign.keyPair();
    const kp = { publicKey: Buffer.from(rawKp.publicKey).toString('hex'), secretKey: rawKp.secretKey };
    const target = 'skill:perf-4peer';
    const ts = Date.now();
    const common = Array.from({ length: 64 }, (_, i) => makeEvent(kp, target, i + 1, undefined, ts));
    const conflicts = common.slice(0, 4).map((p, i) => makeEvent(kp, target, i + 1, p.cid, ts));

    const addrs: string[] = [];
    for (let i = 0; i < 4; i++) {
      const peerDir = path.join(rootDir, `p-${i}`);
      fs.mkdirSync(peerDir, { recursive: true });
      const child = fork(PROVIDER_SCRIPT, [], {
        env: { ...process.env, ANN_IDENTITY_DIR: peerDir, ANN_DB_PATH: path.join(peerDir, 'ledger.sqlite') },
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      });
      children.push(child);
      const addrPromise = new Promise<string>((resolve) => {
        child.on('message', (m: any) => { if (m.address) resolve(m.address); });
      });
      child.send({ protocolMode: 'both', envelopes: i === 3 ? [...common.slice(0, 60), ...conflicts] : common });
      addrs.push(await addrPromise);
    }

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
    });
    stopHandles.push(async () => {
      await created.node.stop();
      await created.datastore?.close();
    });
    for (const addr of addrs) await created.node.dial(multiaddr(addr));

    // Measure v1.0 baseline once
    const v10 = await pullDossiersFromSwarmDetailed(created.node, { baseTarget: target }, verifyToolDossierEnvelope, { preferV11: false });

    // Measure 7 repeated cold-cache v1.1 trials
    const coldLatencies: number[] = [];
    let v11Bytes = 0;
    for (let trial = 0; trial < 7; trial++) {
      await closeDb();
      process.env.ANN_DB_PATH = path.join(rootDir, 'client', `trial-${trial}.sqlite`);
      const t0 = performance.now();
      const res = await pullDossiersFromSwarmDetailed(created.node, { baseTarget: target }, verifyToolDossierEnvelope);
      coldLatencies.push(performance.now() - t0);
      expect(res.accepted).toHaveLength(68);
      v11Bytes = res.stats.response_bytes;
    }

    // Measure 5 warm-cache v1.1 trials
    const warmLatencies: number[] = [];
    let warmBytes = 0;
    for (let trial = 0; trial < 5; trial++) {
      const t0 = performance.now();
      const res = await pullDossiersFromSwarmDetailed(created.node, { baseTarget: target }, verifyToolDossierEnvelope);
      warmLatencies.push(performance.now() - t0);
      expect(res.accepted).toHaveLength(0);
      warmBytes = res.stats.response_bytes;
    }

    console.log('[PERF] samples', JSON.stringify({ coldLatencies, warmLatencies, node: process.version, os: os.release(), cpu: os.cpus()[0].model }));
    coldLatencies.sort((a, b) => a - b);
    warmLatencies.sort((a, b) => a - b);
    const reductionPct = Number(((1 - v11Bytes / v10.stats.response_bytes) * 100).toFixed(1));
    console.log(
      `[PERF] 4-peer v1.0=${v10.stats.response_bytes}B vs v1.1 cold=${v11Bytes}B (-${reductionPct}%) P50=${percentile(coldLatencies, 0.5)}ms P95=${percentile(coldLatencies, 0.95)}ms | warm=${warmBytes}B P50=${percentile(warmLatencies, 0.5)}ms P95=${percentile(warmLatencies, 0.95)}ms`
    );

    expect(reductionPct).toBeGreaterThanOrEqual(65);
    expect(percentile(coldLatencies, 0.95)).toBeLessThanOrEqual(250);
    expect(percentile(warmLatencies, 0.95)).toBeLessThanOrEqual(100);
  });
});
