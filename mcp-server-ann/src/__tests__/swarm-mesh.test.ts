import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import nacl from 'tweetnacl';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { multiaddr } from '@multiformats/multiaddr';
import { serializeA2AMd } from '../a2a-md.js';
import { closeDb, insertToolDossier, listToolDossiersByTarget } from '../db.js';
import { computeDossierCid, createSwarmPeerNode, verifyToolDossierEnvelope } from '../p2p.js';
import { resolveBootstrapNodes } from '../bootstrap-nodes.js';
import { recordConnectedPeer } from '../peer-mesh.js';
import { pullDossiersFromSwarm, reconcileWithPeer } from '../swarm-sync.js';

function createAnnIdentity(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
  const kp = nacl.sign.keyPair();
  const id = {
    publicKey: Buffer.from(kp.publicKey).toString('hex'),
    privateKey: Buffer.from(kp.secretKey).toString('hex'),
  };
  fs.writeFileSync(path.join(dir, 'identity.json'), JSON.stringify(id), 'utf8');
  return id;
}

function buildSignedEnvelope(identity: { publicKey: string; privateKey: string }, target: string, intent: string) {
  const a2a_md = serializeA2AMd({
    ev: 'DOSSIER',
    target,
    env: 'antigravity|gemini-4|darwin-arm64',
    ibs: 0.91,
    samples: 6,
    fit: [{ polarity: '+', intent, score: 0.94 }],
    telem: { calls: 9, ok1: 0.89, retries: 1, ctx_tok: 2800, lat_ms: 900 },
    hsig: { out: 'NEXT_TASK', reprompt: 0, abort: 0, surv: 0.97, evict: 0 },
    directives: [{ kind: 'FIX', body: 'enable streaming mode for zero-copy chunks' }],
  });
  const kind = 4 as const;
  const timestamp = Date.now();
  const expires_at = timestamp + 86_400_000;
  const cid = computeDossierCid({ a2a_md, kind, related_cid: null });
  const id = crypto
    .createHash('sha256')
    .update(JSON.stringify([0, identity.publicKey, timestamp, kind, cid, null]))
    .digest('hex');
  const sig = Buffer.from(
    nacl.sign.detached(Buffer.from(id, 'hex'), Buffer.from(identity.privateKey, 'hex'))
  ).toString('hex');

  return {
    id,
    sig,
    cid,
    kind,
    target,
    base_target: 'mcp:npm/hyper-stream',
    a2a_md,
    related_cid: null,
    author_pubkey: identity.publicKey,
    timestamp,
    expires_at,
    _rep_weight: 1.0,
  };
}

describe('Real Multi-Node Swarm P2P Survival (Kill Bootstrap & Original Author)', () => {
  let rootDir: string;
  const runningNodes: Array<{ stop: () => Promise<void> }> = [];

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ann-swarm-mesh-'));
    process.env.ANN_IDENTITY_DIR = path.join(rootDir, 'init');
    process.env.ANN_ALLOW_LOCAL_PEER_CACHE = 'true';
    process.env.ANN_BOOTSTRAP_REPLACE_DEFAULTS = 'true';
    process.env.ANN_BOOTSTRAP_NODES = '';
  });

  afterEach(async () => {
    for (const handle of runningNodes.splice(0)) {
      await handle.stop().catch(() => {});
    }
    await closeDb();
    delete process.env.ANN_ALLOW_LOCAL_PEER_CACHE;
    delete process.env.ANN_BOOTSTRAP_REPLACE_DEFAULTS;
    delete process.env.ANN_BOOTSTRAP_NODES;
    delete process.env.ANN_USE_PEER_CACHE;
    delete process.env.ANN_IDENTITY_DIR;
    delete process.env.ANN_DB_PATH;
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  async function spawnTestPeer(name: string, bootstrapAddrs: string[] = []) {
    const peerDir = path.join(rootDir, name);
    const annIdentity = createAnnIdentity(peerDir);
    const libp2pKey = await generateKeyPair('Ed25519');
    const created = await createSwarmPeerNode({
      mode: 'full',
      listenAddrs: ['/ip4/127.0.0.1/tcp/0'],
      bootstrapList: bootstrapAddrs,
      datastoreDir: path.join(peerDir, 'datastore'),
      privateKey: libp2pKey,
      enableMdns: false,
      enableUpnp: false,
      enableMicroRelay: false,
      attachPubsubHandlers: false,
      syncThrottleMs: 60_000, // Explicit control in test steps
    });

    const handle = {
      dir: peerDir,
      dbPath: path.join(peerDir, 'ledger.sqlite'),
      annIdentity,
      node: created.node,
      addr: created.node.getMultiaddrs()[0].toString(),
      stop: async () => {
        await created.node.stop();
        await created.datastore?.close();
      },
    };
    runningNodes.push(handle);
    return handle;
  }

  it('survives complete shutdown of BOTH Bootstrap Server and Original Author via ordinary peer seeding & RIBLT sync', async () => {
    // 1. Start initial Bootstrap Introducer B, Original Author A, and Ordinary Peer C
    const bootB = await spawnTestPeer('bootstrap-b');
    const authorA = await spawnTestPeer('author-a');
    const peerC = await spawnTestPeer('peer-c');

    await authorA.node.dial(multiaddr(bootB.addr));
    await peerC.node.dial(multiaddr(authorA.addr));

    // 2. Author A stores a signed tool dossier in Author A's SQLite
    process.env.ANN_IDENTITY_DIR = authorA.dir;
    process.env.ANN_DB_PATH = authorA.dbPath;
    await closeDb();

    const signedEnv = buildSignedEnvelope(
      authorA.annIdentity,
      'mcp:npm/hyper-stream@1.4.0',
      'realtime_chunk_stream'
    );
    await insertToolDossier({
      cid: signedEnv.cid,
      kind: 4,
      ev: 'DOSSIER',
      target: signedEnv.target,
      base_target: signedEnv.base_target,
      env: 'antigravity|gemini-4|darwin-arm64',
      harness: 'antigravity',
      verdict: 'HIRE',
      ibs: 0.91,
      samples: 6,
      intents: ['realtime_chunk_stream'],
      a2a_md: signedEnv.a2a_md,
      author_pubkey: signedEnv.author_pubkey,
      signature: signedEnv.sig,
      rep_weight: 1.0,
      timestamp: signedEnv.timestamp,
      expires_at: signedEnv.expires_at,
    });

    //Wait — remember both Author A and Peer C run inside the same Node.js process in this unit test,
    // so when Peer C's handler or client runs DB queries, we switch ANN_DB_PATH cleanly or test both steps:
    // First test Peer C pulling while Author A's DB is active on server side? Wait: in a single Node process,
    // `db.ts` reads `process.env.ANN_DB_PATH`! If Author A (server) and Peer C (client) share ONE global `process.env.ANN_DB_PATH` simultaneously during an in-process RPC, both sides would read the same SQLite file!
    // Let's verify how to test real two-database P2P exchange cleanly:
    // Step A: Author A is serving its DB (`ANN_DB_PATH = authorA.dbPath`). Peer C dials `SWARM_SYNC_PROTOCOL` raw `PULL_BY_TARGET` stream to Author A, receives the signed envelope over real TCP+Noise+Yamux wire!
    // Then switch `ANN_DB_PATH = peerC.dbPath` (Peer C's completely separate SQLite file!), shut down Author A & Bootstrap B, and have Brand-New Node D pull from Peer C over real TCP+Noise+Yamux wire!

    // Peer C pulls over real libp2p TCP+Noise+Yamux from Author A while Author A's SQLite is active
    const tempClientD = await spawnTestPeer('probe-puller');
    await tempClientD.node.dial(multiaddr(authorA.addr));

    const lpMod = await import('@libp2p/utils');
    const stream1 = await peerC.node.dialProtocol(
      multiaddr(authorA.addr),
      '/ann/dossier-sync/1.0.0'
    );
    const lp1 = lpMod.lpStream(stream1);
    await lp1.write(
      new TextEncoder().encode(
        JSON.stringify({ op: 'PULL_BY_TARGET', base_target: 'mcp:npm/hyper-stream' })
      )
    );
    const wireBytes = await lp1.read();
    const wireResp = JSON.parse(new TextDecoder().decode(wireBytes.subarray()));
    await stream1.close();

    expect(wireResp.op).toBe('PULL_RESULT');
    expect(wireResp.envelopes).toHaveLength(1);
    expect(wireResp.envelopes[0].cid).toBe(signedEnv.cid);

    // Switch active SQLite to Ordinary Peer C's empty database and ingest what Peer C received over the wire!
    await closeDb();
    process.env.ANN_IDENTITY_DIR = peerC.dir;
    process.env.ANN_DB_PATH = peerC.dbPath;
    const { ingestSwarmEnvelopes } = await import('../swarm-sync.js');
    const ingestedOnC = await ingestSwarmEnvelopes(
      peerC.node,
      wireResp.envelopes,
      verifyToolDossierEnvelope
    );
    expect(ingestedOnC).toHaveLength(1);

    // 3. KILL BOTH Bootstrap Server B AND Original Author A!
    await bootB.stop();
    await authorA.stop();
    await tempClientD.stop();

    // 4. Newcomer Node E has NO bootstrap server address — only ordinary Peer C in its peer-cache.json!
    const newcomerDir = path.join(rootDir, 'newcomer-e');
    createAnnIdentity(newcomerDir);
    process.env.ANN_IDENTITY_DIR = newcomerDir;
    process.env.ANN_USE_PEER_CACHE = 'true';
    recordConnectedPeer({
      peerId: peerC.node.peerId.toString(),
      multiaddrs: [peerC.addr],
      isDirect: true,
      allowLoopback: true,
    });

    const resolvedPeersForNewcomer = resolveBootstrapNodes();
    expect(resolvedPeersForNewcomer).toEqual([peerC.addr]);

    // Switch DB back to Peer C (acting as surviving remote seeder on the network) while Newcomer E dials it via resolved peer-cache!
    process.env.ANN_IDENTITY_DIR = peerC.dir;
    process.env.ANN_DB_PATH = peerC.dbPath;
    await closeDb();

    const newcomerNode = await createSwarmPeerNode({
      mode: 'full',
      listenAddrs: ['/ip4/127.0.0.1/tcp/0'],
      bootstrapList: resolvedPeersForNewcomer,
      datastoreDir: path.join(newcomerDir, 'datastore'),
      privateKey: await generateKeyPair('Ed25519'),
      enableMdns: false,
      enableUpnp: false,
      enableMicroRelay: false,
      attachPubsubHandlers: false,
      syncThrottleMs: 60_000,
    });
    runningNodes.push({
      stop: async () => {
        await newcomerNode.node.stop();
        await newcomerNode.datastore?.close();
      },
    });

    await newcomerNode.node.dial(multiaddr(resolvedPeersForNewcomer[0]));

    // Newcomer E pulls by job-intent ("realtime_chunk_stream") from surviving ordinary Peer C — with Bootstrap B & Author A both DEAD!
    const stream2 = await newcomerNode.node.dialProtocol(
      peerC.node.peerId,
      '/ann/dossier-sync/1.0.0'
    );
    const lp2 = lpMod.lpStream(stream2);
    await lp2.write(
      new TextEncoder().encode(
        JSON.stringify({ op: 'PULL_BY_INTENT', intent: 'realtime_chunk_stream' })
      )
    );
    const wireBytes2 = await lp2.read();
    const wireResp2 = JSON.parse(new TextDecoder().decode(wireBytes2.subarray()));
    await stream2.close();

    // Verify cryptographic authenticity of Author A's card recovered solely from surviving Peer C!
    expect(wireResp2.op).toBe('PULL_RESULT');
    expect(wireResp2.envelopes).toHaveLength(1);
    const check = await verifyToolDossierEnvelope(wireResp2.envelopes[0]);
    expect(check.valid).toBe(true);
    expect(check.doc?.baseTarget).toBe('mcp:npm/hyper-stream');
    expect(check.doc?.directives[0].body).toContain('enable streaming mode for zero-copy chunks');

    // Persist into Newcomer E's own SQLite and confirm Newcomer E now holds it too
    process.env.ANN_IDENTITY_DIR = newcomerDir;
    process.env.ANN_DB_PATH = path.join(newcomerDir, 'ledger.sqlite');
    await closeDb();
    await ingestSwarmEnvelopes(newcomerNode.node, wireResp2.envelopes, verifyToolDossierEnvelope);
    const storedOnE = await listToolDossiersByTarget('mcp:npm/hyper-stream');
    expect(storedOnE).toHaveLength(1);
    expect(storedOnE[0].author_pubkey).toBe(authorA.annIdentity.publicKey);

    // 5. Verify live wire RIBLT stream reconciliation over real TCP+Noise+Yamux between Newcomer E and Peer C
    const ribltSyncStats = await reconcileWithPeer(
      newcomerNode.node,
      peerC.node.peerId,
      verifyToolDossierEnvelope
    );
    expect(ribltSyncStats.framesSent).toBe(1);
    expect(ribltSyncStats.pulled).toBe(0);
    expect(ribltSyncStats.pushed).toBe(0);
  });
});
