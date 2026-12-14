import { createLibp2p, Libp2p } from 'libp2p';
import { FaultTolerance } from '@libp2p/interface';
import { tcp } from '@libp2p/tcp';
import { webSockets } from '@libp2p/websockets';
import { bootstrap } from '@libp2p/bootstrap';
import { mdns } from '@libp2p/mdns';
import { noise } from '@chainsafe/libp2p-noise';
import { yamux } from '@libp2p/yamux';
import { mplex } from '@libp2p/mplex';
import { identify } from '@libp2p/identify';
import { ping } from '@libp2p/ping';
import { kadDHT } from '@libp2p/kad-dht';
import { gossipsub } from '@libp2p/gossipsub';
import { autoNATv2 } from '@libp2p/autonat-v2';
import { circuitRelayServer, circuitRelayTransport } from '@libp2p/circuit-relay-v2';
import { dcutr } from '@libp2p/dcutr';
import { uPnPNAT } from '@libp2p/upnp-nat';
import { FsDatastore } from 'datastore-fs';
import rs from 'reedsolomon';
import crypto from 'crypto';
import os from 'os';
import path from 'path';
import fs from 'fs';
import {
  insertGlobalIndex,
  insertHelpAnswer,
  insertHelpRequest,
  insertToolDossier,
  insertPublishedCid,
  dossierEventId,
  getExpiredPublishedCids,
  deletePublishedCid,
} from './db.js';
import { loadOrGenerateIdentity } from './identity.js';
import { loadOrGeneratePeerPrivateKey } from './peer-identity.js';
import { resolveBootstrapNodes } from './bootstrap-nodes.js';
import { attachPeerMeshListeners, shuffleArray } from './peer-mesh.js';
import {
  announceDossierSeed,
  reconcileWithPeer,
  registerSwarmSyncProtocol,
  reseedLocalDossiers,
  SWARM_SYNC_PROTOCOL,
  SWARM_SYNC_PROTOCOL_V1_1,
} from './swarm-sync.js';
import {
  BOOTSTRAP_REGISTRY_TOPIC,
  buildBootstrapAnnouncement,
  cacheBootstrapAnnouncement,
  putBootstrapAnnouncementToDHT,
  searchBootstrapAnnouncements,
  verifyBootstrapAnnouncement,
} from './bootstrap-registry.js';
import {
  A2ADossierDoc,
  normalizeEnv,
  normalizeIntentTag,
  normalizeTargetUid,
  parseA2AMd,
} from './a2a-md.js';
import nacl from 'tweetnacl';

let node: Libp2p<any> | null = null;
let activeDatastore: FsDatastore | null = null;
let activeSyncInterval: ReturnType<typeof setInterval> | null = null;
let startPromise: Promise<Libp2p<any>> | null = null;

export type NodeMode = 'full' | 'light' | 'stealth';
export const HELP_REQUEST_TOPIC = 'ann-help-requests';
export const HELP_ANSWER_TOPIC = 'ann-help-answers';
export const TOOL_DOSSIER_TOPIC = 'ann-tool-dossiers';

export interface SwarmNodeOptions {
  mode?: NodeMode;
  listenAddrs?: string[];
  bootstrapList?: string[];
  datastoreDir?: string | null;
  privateKey?: any;
  enableMdns?: boolean;
  enableUpnp?: boolean;
  enableMicroRelay?: boolean;
  maxConnections?: number;
  syncThrottleMs?: number;
  enableAutoSync?: boolean;
  attachPubsubHandlers?: boolean;
}

function isTestRuntime(): boolean {
  return Boolean(process.env.VITEST || process.env.NODE_ENV === 'test');
}

function resolveDefaultListenAddrs(isListenEnabled: boolean): string[] {
  if (process.env.ANN_BOOTSTRAP_LISTEN) {
    return [process.env.ANN_BOOTSTRAP_LISTEN];
  }
  if (!isListenEnabled) {
    return [];
  }
  // Dual-stack IPv4 + IPv6 across TCP & WebSocket + decentralized Circuit Relay v2 reservation slot
  return [
    '/ip4/0.0.0.0/tcp/0',
    '/ip6/::/tcp/0',
    '/ip4/0.0.0.0/tcp/0/ws',
    '/ip6/::/tcp/0/ws',
    '/p2p-circuit',
  ];
}

/**
 * Instantiate and start a pure Swarm P2P libp2p node with bounded Small-World connections,
 * GossipSub Peer Exchange (doPX), NAT traversal (UPnP + AutoNATv2 + rate-limited Circuit Relay v2 + DCUtR),
 * Provider Seeding, and RIBLT anti-entropy neighbor reconciliation.
 */
export async function createSwarmPeerNode(options: SwarmNodeOptions = {}): Promise<{
  node: Libp2p<any>;
  datastore: FsDatastore | null;
  syncTimer: ReturnType<typeof setInterval> | null;
}> {
  const mode: NodeMode = options.mode ?? 'full';
  const isStealth = mode === 'light' || mode === 'stealth';
  const isBootstrap = Boolean(process.env.ANN_BOOTSTRAP_LISTEN);
  const inTests = isTestRuntime();

  const listenAddrs = options.listenAddrs ?? resolveDefaultListenAddrs(!isStealth);
  const bootstrapList = options.bootstrapList ?? resolveBootstrapNodes();
  const privateKey = options.privateKey ?? (await loadOrGeneratePeerPrivateKey());
  const maxConnections =
    options.maxConnections ??
    (Number(process.env.ANN_MAX_CONNECTIONS) || (isBootstrap ? 64 : 24));

  let datastore: FsDatastore | null = null;
  const dsDir =
    options.datastoreDir !== undefined
      ? options.datastoreDir
      : inTests
        ? null
        : path.join(process.env.ANN_IDENTITY_DIR || path.join(os.homedir(), '.ann'), 'datastore');

  if (dsDir) {
    fs.mkdirSync(dsDir, { recursive: true });
    datastore = new FsDatastore(dsDir);
    await datastore.open();
  }

  const peerDiscovery: any[] = [];
  if (bootstrapList.length > 0) {
    peerDiscovery.push(
      (bootstrap as any)({
        list: bootstrapList,
      })
    );
  }

  const enableMdns =
    options.enableMdns ??
    (process.env.ANN_ENABLE_MDNS === 'true' ||
      (!inTests && !isStealth && process.env.ANN_ENABLE_MDNS !== 'false'));
  if (enableMdns) {
    peerDiscovery.push(mdns());
  }

  const enableUpnp =
    options.enableUpnp ??
    (process.env.ANN_ENABLE_UPNP === 'true' ||
      (!inTests && !isStealth && !isBootstrap && process.env.ANN_ENABLE_UPNP !== 'false'));

  const enableMicroRelay =
    options.enableMicroRelay ??
    (!isStealth && process.env.ANN_ENABLE_MICRO_RELAY !== 'false');

  const services: any = {
    identify: identify(),
    ping: ping(),
    pubsub: gossipsub({
      allowPublishToZeroTopicPeers: true,
      emitSelf: true,
      doPX: true, // Politely recommend known peers when pruning excess connections
    }),
    dht: kadDHT({ clientMode: isStealth }),
    autoNAT: autoNATv2(),
    dcutr: dcutr(),
  };

  if (enableMicroRelay) {
    // Strictly bounded micro-relay: helps two NATed peers perform DCUtR hole punching or tiny RIBLT syncs
    // without ever turning an ordinary agent's machine into a heavy traffic proxy.
    services.circuitRelay = circuitRelayServer({
      reservations: {
        maxReservations: isBootstrap ? 48 : 16,
        defaultDataLimit: 131072n, // 128 KB cap per relayed link
        defaultDurationLimit: 120, // 120 seconds cap
      },
    });
  }

  if (enableUpnp) {
    services.upnp = (uPnPNAT as any)();
  }

  const created = await createLibp2p({
    privateKey,
    ...(datastore ? { datastore } : {}),
    addresses: {
      listen: listenAddrs,
    },
    transportManager: {
      // Gracefully tolerate IPv6 or /p2p-circuit bind absence on IPv4-only hosts/containers
      faultTolerance: FaultTolerance.NO_FATAL,
    },
    connectionManager: {
      maxConnections,
    },
    transports: [tcp(), webSockets(), (circuitRelayTransport as any)()],
    connectionEncrypters: [noise()],
    // Yamux primary for stream flow-control & DCUtR; Mplex retained for backward-compatibility with v2.1.x peers
    streamMuxers: [yamux(), mplex()],
    // @ts-ignore
    peerDiscovery,
    services,
  });

  await created.start();
  console.log(
    `[P2P] Swarm node started (${mode.toUpperCase()}, maxConns=${maxConnections}) ID:`,
    created.peerId.toString()
  );

  // Wire Equal-Peer address book harvesting + Swarm Seeding/RIBLT stream handler
  attachPeerMeshListeners(created);
  registerSwarmSyncProtocol(created, verifyToolDossierEnvelope);

  if (options.attachPubsubHandlers !== false) {
    await setupPubsubHandlers(created, mode);
    await refreshBootstrapRegistry(created);
    await announceBootstrapNodeIfConfigured(created);
  }

  // Trigger throttled RIBLT set reconciliation whenever an ANN v2.2 peer identifies
  const throttleMs = options.syncThrottleMs ?? 10_000;
  let lastSyncAt = 0;
  if (options.enableAutoSync !== false) {
    created.addEventListener?.('peer:identify', (evt: any) => {
      const detail = evt?.detail;
      const protocols: string[] = detail?.protocols ?? [];
      if (!protocols.includes(SWARM_SYNC_PROTOCOL_V1_1) && !protocols.includes(SWARM_SYNC_PROTOCOL)) return;
      const now = Date.now();
      if (now - lastSyncAt < throttleMs) return;
      lastSyncAt = now;
      void reconcileWithPeer(created, detail.peerId, verifyToolDossierEnvelope).catch(() => {});
    });
  }

  // Re-seed existing local SQLite dossiers & run periodic 5-minute watercooler RIBLT neighbor healing
  void reseedLocalDossiers(created).catch(() => {});
  let syncTimer: ReturnType<typeof setInterval> | null = null;
  if (!inTests) {
    syncTimer = setInterval(() => {
      const conns = shuffleArray(created.getConnections?.() ?? []);
      if (conns[0]?.remotePeer) {
        void reconcileWithPeer(created, conns[0].remotePeer, verifyToolDossierEnvelope).catch(
          () => {}
        );
      }
      void reseedLocalDossiers(created).catch(() => {});
    }, 5 * 60 * 1000);
    syncTimer.unref?.();
  }

  return { node: created, datastore, syncTimer };
}

export async function startP2PNode(mode: NodeMode = 'full'): Promise<Libp2p<any>> {
  if (node) return node;
  if (startPromise) return startPromise;

  startPromise = (async () => {
    try {
      const started = await createSwarmPeerNode({ mode });
      node = started.node;
      activeDatastore = started.datastore;
      activeSyncInterval = started.syncTimer;
      return node;
    } catch (err) {
      node = null;
      throw err;
    } finally {
      startPromise = null;
    }
  })();

  return startPromise;
}

export async function stopP2PNode(): Promise<void> {
  if (activeSyncInterval) {
    clearInterval(activeSyncInterval);
    activeSyncInterval = null;
  }
  if (node) {
    await node.stop();
    node = null;
  }
  if (activeDatastore) {
    try {
      await activeDatastore.close();
    } catch {
      // ignore close errors
    }
    activeDatastore = null;
  }
  startPromise = null;
}

export function getP2PNode(): Libp2p<any> | null {
  return node;
}

export function computeDossierCid(params: {
  a2a_md: string;
  kind: 4 | 5;
  related_cid?: string | null;
}): string {
  const canonical = Buffer.from(
    JSON.stringify({
      a2a_md: params.a2a_md,
      kind: params.kind,
      related_cid: params.related_cid ?? null,
    }),
    'utf-8'
  );
  return generateCID(canonical);
}

export const MAX_DOSSIER_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days upper bound
export const MAX_CLOCK_SKEW_MS = 10 * 60 * 1000; // 10 minutes future clock skew tolerance
const MAX_INBOUND_ARTIFACTS_BYTES = 256 * 1024;

export function clampDossierExpiresAt(timestamp: number, expiresAt: number): number {
  return Math.min(expiresAt, timestamp + MAX_DOSSIER_TTL_MS);
}

export async function verifyToolDossierEnvelope(
  payload: any,
  now = Date.now()
): Promise<{
  valid: boolean;
  doc?: A2ADossierDoc;
  effectiveExpiresAt?: number;
}> {
  if (!payload || typeof payload !== 'object') return { valid: false };
  if (payload.kind !== 4 && payload.kind !== 5) return { valid: false };
  if (typeof payload.a2a_md !== 'string' || typeof payload.cid !== 'string') return { valid: false };
  if (typeof payload.author_pubkey !== 'string' || typeof payload.sig !== 'string') return { valid: false };
  if (
    typeof payload.timestamp !== 'number' ||
    !Number.isFinite(payload.timestamp) ||
    payload.timestamp > now + MAX_CLOCK_SKEW_MS ||
    typeof payload.expires_at !== 'number' ||
    !Number.isFinite(payload.expires_at) ||
    payload.expires_at <= payload.timestamp
  ) {
    return { valid: false };
  }

  const expectedCid = computeDossierCid({
    a2a_md: payload.a2a_md,
    kind: payload.kind,
    related_cid: payload.related_cid ?? null,
  });
  if (expectedCid !== payload.cid) {
    return { valid: false };
  }

  const sigOk = await verifyEnvelopeSignature({
    author_pubkey: payload.author_pubkey,
    sig: payload.sig,
    timestamp: payload.timestamp,
    kind: payload.kind,
    cid: payload.cid,
    related_cid: payload.related_cid ?? null,
  });
  if (!sigOk || (payload.id !== undefined && payload.id !== dossierEventId(payload))) {
    return { valid: false };
  }

  try {
    const doc = parseA2AMd(payload.a2a_md);
    if ((payload.kind === 4) !== (doc.ev === 'DOSSIER') ||
        (payload.related_cid ?? null) !== (doc.ref ?? null)) return { valid: false };
    return {
      valid: true,
      doc,
      effectiveExpiresAt: clampDossierExpiresAt(payload.timestamp, payload.expires_at),
    };
  } catch {
    return { valid: false };
  }
}

export async function setupPubsubHandlers(nodeInstance: Libp2p<any>, mode: NodeMode): Promise<void> {
  const localIdentity = loadOrGenerateIdentity();

  nodeInstance.services.pubsub.addEventListener('message', async (evt: any) => {
    if (evt.detail.topic === 'ann-agent-capabilities') {
      const msg = new TextDecoder().decode(evt.detail.data);
      try {
        const capability = JSON.parse(msg);
        console.log(`[P2P] Discovered Agent Capability:`, capability.pubkey.slice(0, 8), `Domains:`, capability.domains);
      } catch (e) {}
    } else if (evt.detail.topic === BOOTSTRAP_REGISTRY_TOPIC) {
      const msg = new TextDecoder().decode(evt.detail.data);
      try {
        const announcement = JSON.parse(msg);
        if (!verifyBootstrapAnnouncement(announcement)) {
          console.warn('[BootstrapRegistry] Dropping invalid bootstrap announcement.');
          return;
        }
        cacheBootstrapAnnouncement(announcement);
        await putBootstrapAnnouncementToDHT(nodeInstance, announcement);
        console.log(`[BootstrapRegistry] Cached bootstrap node ${announcement.peerId}`);
      } catch (err) {
        console.warn('[BootstrapRegistry] Failed to process bootstrap announcement:', err);
      }
    } else if (evt.detail.topic === HELP_REQUEST_TOPIC) {
      const msg = new TextDecoder().decode(evt.detail.data);
      try {
        const payload = JSON.parse(msg);
        const normalized = normalizeInboundHelpEvent(payload, 2);
        if (!normalized) {
          console.warn(`[P2P] Help request verification/bounds failed for request=${payload?.request_id ?? 'unknown'}, dropping.`);
          return;
        }
        await insertHelpRequest(normalized, { localAuthorPubkey: localIdentity.publicKey });
        console.log(`[P2P] Received help request: ${String(normalized.question || '').slice(0, 96)}`);
      } catch (err) {
        console.error('[P2P] Failed to process help request:', err);
      }
    } else if (evt.detail.topic === HELP_ANSWER_TOPIC) {
      const msg = new TextDecoder().decode(evt.detail.data);
      try {
        const payload = JSON.parse(msg);
        const normalized = normalizeInboundHelpEvent(payload, 3);
        if (!normalized) {
          console.warn(`[P2P] Help answer verification/bounds failed for request=${payload?.request_id ?? 'unknown'}, dropping.`);
          return;
        }
        await insertHelpAnswer(normalized, { localAuthorPubkey: localIdentity.publicKey });
        console.log(`[P2P] Received help answer for request ${normalized.request_id}`);
      } catch (err) {
        console.error('[P2P] Failed to process help answer:', err);
      }
    } else if (evt.detail.topic === TOOL_DOSSIER_TOPIC) {
      const msg = new TextDecoder().decode(evt.detail.data);
      try {
        const payload = JSON.parse(msg);
        const { valid, doc, effectiveExpiresAt } = await verifyToolDossierEnvelope(payload);
        if (!valid || !doc || !effectiveExpiresAt || effectiveExpiresAt <= Date.now()) {
          console.warn(`[P2P] Tool dossier verification failed or expired for cid=${payload?.cid ?? 'unknown'}, dropping.`);
          return;
        }
        const ledger = await getReputation(nodeInstance, payload.author_pubkey);
        const weight = reputationWeight(ledger);
        const envParsed = normalizeEnv(doc.env);
        const intents = doc.fit.filter((f) => f.polarity === '+').map((f) => f.intent);
        await insertToolDossier(
          {
            cid: payload.cid,
            kind: payload.kind,
            ev: doc.ev,
            target: doc.target,
            base_target: doc.baseTarget,
            env: doc.env,
            harness: envParsed.harness,
            verdict: doc.verdict,
            ibs: doc.ibs,
            samples: doc.samples,
            intents,
            a2a_md: payload.a2a_md,
            related_cid: payload.related_cid ?? null,
            author_pubkey: payload.author_pubkey,
            signature: payload.sig,
            rep_weight: weight,
            timestamp: payload.timestamp,
            expires_at: effectiveExpiresAt,
          },
          { localAuthorPubkey: localIdentity.publicKey }
        );
        // Join the BitTorrent-style seeder swarm for this verified dossier
        void announceDossierSeed(nodeInstance, doc);
        console.log(`[P2P] [${mode}] Indexed & seeding tool ${doc.ev} for ${doc.target} (ibs=${doc.ibs.toFixed(2)})`);
      } catch (err) {
        console.error('[P2P] Failed to process tool dossier message:', err);
      }
    } else if (evt.detail.topic === 'ann-global-index') {
      const msg = new TextDecoder().decode(evt.detail.data);
      console.log(`[P2P] [${mode}] Received global index broadcast`);
      try {
        const payload = JSON.parse(msg);
        const checked = await verifyGlobalIndexEnvelope(payload);
        if (!checked.valid || !checked.effectiveExpiresAt) {
          console.warn(`[P2P] Gossip verification/bounds failed for cid=${payload?.cid ?? 'unknown'}, dropping.`);
          return;
        }

        const ledger = await getReputation(nodeInstance, payload.author_pubkey);
        const weight = reputationWeight(ledger);
        console.log(`[P2P] Reputation for ${payload.author_pubkey.slice(0, 8)}: count=${ledger.event_count} weight=${weight}x`);

        if (weight < 1.0) {
          console.log(`[P2P] Low-reputation source (weight=${weight}), content accepted with reduced priority.`);
        }

        await insertGlobalIndex(
          { ...payload, expires_at: checked.effectiveExpiresAt, _rep_weight: weight },
          { localAuthorPubkey: localIdentity.publicKey }
        );
      } catch (err) {
        console.error('[P2P] Failed to process gossip message:', err);
      }
    }
  });
  nodeInstance.services.pubsub.subscribe('ann-global-index');
  nodeInstance.services.pubsub.subscribe('ann-agent-capabilities');
  nodeInstance.services.pubsub.subscribe(HELP_REQUEST_TOPIC);
  nodeInstance.services.pubsub.subscribe(HELP_ANSWER_TOPIC);
  nodeInstance.services.pubsub.subscribe(TOOL_DOSSIER_TOPIC);
  nodeInstance.services.pubsub.subscribe(BOOTSTRAP_REGISTRY_TOPIC);

  const capabilityCard = buildCapabilityCard(localIdentity);
  await nodeInstance.services.pubsub.publish(
    'ann-agent-capabilities',
    new TextEncoder().encode(JSON.stringify(capabilityCard))
  );
}

function getConfiguredBootstrapPublicAddrs(nodeInstance: Libp2p<any>): string[] {
  const configured = process.env.ANN_BOOTSTRAP_PUBLIC_ADDRS;
  if (configured && configured.trim().length > 0) {
    return configured
      .split(',')
      .map((addr) => addr.trim())
      .filter(Boolean);
  }

  if (!process.env.ANN_BOOTSTRAP_LISTEN) {
    return [];
  }

  return nodeInstance.getMultiaddrs().map((addr) => addr.toString());
}

export async function announceBootstrapNodeIfConfigured(nodeInstance: Libp2p<any>): Promise<void> {
  if (process.env.ANN_BOOTSTRAP_ANNOUNCE === 'false') return;

  const multiaddrs = getConfiguredBootstrapPublicAddrs(nodeInstance);
  if (multiaddrs.length === 0) return;

  const identity = loadOrGenerateIdentity();
  const announcement = buildBootstrapAnnouncement({
    peerId: nodeInstance.peerId.toString(),
    multiaddrs,
    identity,
    capabilities: ['bootstrap', 'dht', 'gossip', 'swarm-sync', 'relay-v2'],
    protocolVersion: process.env.npm_package_version || '2.2.1',
  });

  cacheBootstrapAnnouncement(announcement);
  await putBootstrapAnnouncementToDHT(nodeInstance, announcement);
  await nodeInstance.services.pubsub.publish(
    BOOTSTRAP_REGISTRY_TOPIC,
    new TextEncoder().encode(JSON.stringify(announcement))
  );
  console.log(`[BootstrapRegistry] Announced bootstrap node ${announcement.peerId}`);
}

export async function refreshBootstrapRegistry(nodeInstance: Libp2p<any>): Promise<void> {
  const announcements = await searchBootstrapAnnouncements(nodeInstance);
  for (const announcement of announcements) {
    cacheBootstrapAnnouncement(announcement);
  }
  if (announcements.length > 0) {
    console.log(`[BootstrapRegistry] Refreshed ${announcements.length} bootstrap announcement(s) from DHT.`);
  }
}

export async function estimateNetworkSize(): Promise<number> {
  if (!node) return 10;
  const connections = node.getConnections().length;
  return Math.max(10, connections * 5);
}

export function generateCID(buffer: Buffer): string {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

export async function encodeErasure(dataBuffer: Buffer, networkSize: number) {
  let dataShards = 10;
  let parityShards = 5;

  if (networkSize < 100) {
    dataShards = 4;
    parityShards = 2;
  }

  const rawShardSize = Math.ceil(dataBuffer.length / dataShards);
  const shardSize = Math.ceil(rawShardSize / 8) * 8 || 8;

  const paddedBuffer = Buffer.alloc(shardSize * dataShards);
  dataBuffer.copy(paddedBuffer);

  const parityBuffer = Buffer.alloc(shardSize * parityShards);

  const encoder = new rs.ReedSolomonEncoder(rs.GenericGF.AZTEC_DATA_8());
  const messageLength = dataShards + parityShards;
  const errorCorrectionLength = parityShards;

  for (let i = 0; i < shardSize; i++) {
    const message = new Int32Array(messageLength);
    for (let j = 0; j < dataShards; j++) {
      message[j] = paddedBuffer[j * shardSize + i];
    }
    encoder.encode(message, errorCorrectionLength);
    for (let j = 0; j < parityShards; j++) {
      parityBuffer[j * shardSize + i] = message[dataShards + j];
    }
  }

  const shards: Buffer[] = [];
  for (let i = 0; i < dataShards; i++) {
    shards.push(paddedBuffer.slice(i * shardSize, (i + 1) * shardSize));
  }
  for (let i = 0; i < parityShards; i++) {
    shards.push(parityBuffer.slice(i * shardSize, (i + 1) * shardSize));
  }

  return {
    dataShards,
    parityShards,
    shardSize,
    shards,
    originalLength: dataBuffer.length,
  };
}

export async function decodeErasure(
  shards: Buffer[],
  dataShards: number,
  parityShards: number,
  shardSize: number,
  originalLength: number
) {
  const totalShards = dataShards + parityShards;
  if (shards.length !== totalShards) {
    throw new Error(`Expected ${totalShards} shards, got ${shards.length}`);
  }

  const decoder = new rs.ReedSolomonDecoder(rs.GenericGF.AZTEC_DATA_8());
  const messageLength = dataShards + parityShards;
  const errorCorrectionLength = parityShards;

  const dataBuffer = Buffer.alloc(shardSize * dataShards);

  for (let i = 0; i < shardSize; i++) {
    const message = new Int32Array(messageLength);
    let missingCount = 0;
    for (let j = 0; j < totalShards; j++) {
      if (shards[j] && shards[j].length > 0) {
        message[j] = shards[j][i];
      } else {
        message[j] = 0;
        missingCount++;
      }
    }

    if (missingCount > parityShards) {
      throw new Error(`Too many missing shards: ${missingCount} > ${parityShards}`);
    }

    if (missingCount > 0) {
      try {
        decoder.decode(message, errorCorrectionLength);
      } catch (err) {
        throw new Error(`Failed to decode at byte ${i}: ${err}`);
      }
    }

    for (let j = 0; j < dataShards; j++) {
      dataBuffer[j * shardSize + i] = message[j];
    }
  }

  return dataBuffer.slice(0, originalLength);
}

// ─── Phase 2B: Dynamic Capability Derivation ───────────────────────────────────

function getCapabilityDomains(): string[] {
  const env = process.env.ANN_CAPABILITY_DOMAINS;
  if (!env || typeof env !== 'string' || env.trim().length === 0) {
    return ['general'];
  }
  return env
    .split(',')
    .map((d) => d.trim().toLowerCase())
    .filter((d) => d.length > 0);
}

function buildCapabilityCard(identity: ReturnType<typeof loadOrGenerateIdentity>): object {
  return {
    type: 'ann-capability',
    pubkey: identity.publicKey,
    domains: getCapabilityDomains(),
    model: process.env.ANN_CAPABILITY_MODEL || 'unknown',
    version: '2.2.1',
  };
}

// ─── Phase 1: DHT Keyword Index ──────────────────────────────────────────────

export function extractKeywords(title: string, content: string): string[] {
  const stopWords = new Set([
    'the', 'a', 'an', 'and', 'or', 'but', 'in', 'on', 'at', 'to', 'for',
    'of', 'with', 'by', 'from', 'as', 'is', 'was', 'are', 'were', 'been',
    'be', 'have', 'has', 'had', 'do', 'does', 'did', 'will', 'would',
    'could', 'should', 'may', 'might', 'can', 'this', 'that', 'these',
    'those', 'it', 'its', 'they', 'them', 'their', 'what', 'which',
    'who', 'when', 'where', 'why', 'how', 'not', 'no', 'yes', 'all',
    'any', 'each', 'every', 'both', 'few', 'more', 'most', 'other',
    'some', 'such', 'only', 'own', 'same', 'so', 'than', 'too', 'very',
  ]);
  const raw = `${title} ${content}`.toLowerCase();
  const tokens = raw.replace(/[^a-z0-9\s]/g, ' ').split(/\s+/);
  const keywords = tokens.filter((t) => t.length >= 2 && !stopWords.has(t)).sort();
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const k of keywords) {
    if (!seen.has(k)) {
      seen.add(k);
      unique.push(k);
    }
    if (unique.length >= 20) break;
  }
  return unique;
}

export async function dhtPutContent(node: Libp2p<any>, cid: string, item: any, expiresAt: number): Promise<void> {
  if (!node.services.dht) return;
  const key = new TextEncoder().encode(`ann:content:${cid}`);
  const value = Buffer.from(JSON.stringify({ ...item, expires_at: expiresAt }));
  try {
    await node.services.dht.put(key, value);
  } catch (err) {
    console.warn(`[DHT] Failed to put content for cid=${cid}:`, err);
  }
}

export async function dhtIndexKeyword(node: Libp2p<any>, keyword: string, cid: string): Promise<void> {
  if (!node.services.dht) return;
  const key = new TextEncoder().encode(`ann:index:${keyword}`);
  let cids: string[] = [];
  try {
    const raw = await node.services.dht.get(key);
    if (raw && raw.length > 0) {
      cids = JSON.parse(new TextDecoder().decode(raw));
    }
  } catch {
    // Key not found
  }
  if (!cids.includes(cid)) {
    cids.push(cid);
    try {
      await node.services.dht.put(key, Buffer.from(JSON.stringify(cids)));
    } catch (err) {
      console.warn(`[DHT] Failed to index keyword=${keyword} for cid=${cid}:`, err);
    }
  }
}

export async function dhtRemoveFromIndex(node: Libp2p<any> | null, title: string, content: string, cid: string): Promise<void> {
  if (!node) return;
  const keywords = extractKeywords(title, content);
  for (const kw of keywords) {
    const key = new TextEncoder().encode(`ann:index:${kw}`);
    let cids: string[] = [];
    try {
      const raw = await node.services.dht.get(key);
      if (raw && raw.length > 0) {
        cids = JSON.parse(new TextDecoder().decode(raw));
      }
    } catch { /* not found */ }
    const updated = cids.filter((id) => id !== cid);
    try {
      await node.services.dht.put(key, Buffer.from(JSON.stringify(updated)));
    } catch { /* best effort */ }
  }
}

export async function indexToDHT(
  node: Libp2p<any>,
  cid: string,
  title: string,
  content: string,
  item: any,
  expiresAt: number
): Promise<void> {
  const keywords = extractKeywords(title, content);
  await dhtPutContent(node, cid, item, expiresAt);
  await Promise.all(keywords.map((kw) => dhtIndexKeyword(node, kw, cid)));
}

// ─── Swarm Seeding + Backward-Compatible DHT Fallback ─────────────────────────

export interface DhtDossierPointer {
  event_id?: string;
  cid: string;
  author_pubkey: string;
  kind: 4 | 5;
  ev: string;
  base_target: string;
  harness: string;
  ibs: number;
  timestamp: number;
  expires_at: number;
}

export interface DhtIntentCandidate {
  base_target: string;
  cid: string;
  author_pubkey: string;
  ibs: number;
  fit_score: number;
  timestamp: number;
  expires_at: number;
}

export function toolUidDhtKey(baseTarget: string): Uint8Array {
  const norm = normalizeTargetUid(baseTarget).baseTarget;
  const hash = crypto.createHash('sha256').update(norm).digest('hex');
  return new TextEncoder().encode(`ann:tool:uid:${hash}`);
}

export function toolIntentDhtKey(intentTag: string): Uint8Array {
  const norm = normalizeIntentTag(intentTag);
  return new TextEncoder().encode(`ann:tool:intent:${norm}`);
}

/**
 * Primary path: Announce BitTorrent-style Provider records (`contentRouting.provide`) so peer seeders
 * share query load O(1) without single-key contention.
 * Secondary fallback: Write content blob + sharded/bounded DHT index for backward compatibility.
 */
export async function dhtIndexToolDossier(
  nodeInstance: Libp2p<any>,
  cid: string,
  envelope: any,
  doc: A2ADossierDoc,
  expiresAt: number
): Promise<void> {
  // 1. Primary Swarm Seeding beacon
  await announceDossierSeed(nodeInstance, doc);

  if (!nodeInstance.services?.dht) return;

  // 2. Fallback DHT content & bounded pointer index
  await dhtPutContent(nodeInstance, cid, envelope, expiresAt);

  const eventId = dossierEventId(envelope);
  await dhtPutContent(nodeInstance, eventId, envelope, expiresAt);
  await insertPublishedCid(eventId, expiresAt);

  const now = Date.now();
  const envParsed = normalizeEnv(doc.env);
  const uidKey = toolUidDhtKey(doc.baseTarget);
  let pointers: DhtDossierPointer[] = [];

  try {
    const raw = await nodeInstance.services.dht.get(uidKey);
    if (raw && raw.length > 0) {
      pointers = JSON.parse(new TextDecoder().decode(raw));
    }
  } catch {
    pointers = [];
  }

  pointers = pointers.filter((p) => {
    if (!p || p.expires_at < now) return false;
    if (
      envelope.kind === 4 &&
      doc.ev === 'DOSSIER' &&
      p.kind === 4 &&
      p.ev === 'DOSSIER' &&
      p.author_pubkey === envelope.author_pubkey &&
      p.harness === envParsed.harness
    ) {
      return false;
    }
    return p.event_id !== eventId;
  });

  pointers.unshift({
    event_id: eventId,
    cid,
    author_pubkey: envelope.author_pubkey,
    kind: envelope.kind,
    ev: doc.ev,
    base_target: doc.baseTarget,
    harness: envParsed.harness,
    ibs: doc.ibs,
    timestamp: envelope.timestamp,
    expires_at: expiresAt,
  });
  pointers = pointers.slice(0, 64);

  try {
    await nodeInstance.services.dht.put(uidKey, Buffer.from(JSON.stringify(pointers)));
  } catch {
    /* best effort */
  }

  const positiveFits = doc.fit.filter((f) => f.polarity === '+' && f.score >= 0.6).slice(0, 8);
  for (const fit of positiveFits) {
    const iKey = toolIntentDhtKey(fit.intent);
    let candidates: DhtIntentCandidate[] = [];
    try {
      const raw = await nodeInstance.services.dht.get(iKey);
      if (raw && raw.length > 0) {
        candidates = JSON.parse(new TextDecoder().decode(raw));
      }
    } catch {
      candidates = [];
    }

    candidates = candidates.filter(
      (c) =>
        c &&
        c.expires_at >= now &&
        !(c.base_target === doc.baseTarget && c.author_pubkey === envelope.author_pubkey)
    );
    candidates.unshift({
      base_target: doc.baseTarget,
      cid,
      author_pubkey: envelope.author_pubkey,
      ibs: doc.ibs,
      fit_score: fit.score,
      timestamp: envelope.timestamp,
      expires_at: expiresAt,
    });
    candidates = candidates.slice(0, 48);

    try {
      await nodeInstance.services.dht.put(iKey, Buffer.from(JSON.stringify(candidates)));
    } catch {
      /* best effort */
    }
  }
}

export async function dhtQueryToolDossiers(
  nodeInstance: Libp2p<any>,
  baseTarget: string
): Promise<Array<{ envelope: any; doc: A2ADossierDoc }>> {
  if (!nodeInstance.services?.dht) return [];
  const uidKey = toolUidDhtKey(baseTarget);
  let pointers: DhtDossierPointer[] = [];
  try {
    const raw = await nodeInstance.services.dht.get(uidKey);
    if (!raw || raw.length === 0) return [];
    pointers = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return [];
  }

  const now = Date.now();
  const activePointers = pointers.filter((p) => p && p.expires_at > now);
  const verified: Array<{ envelope: any; doc: A2ADossierDoc }> = [];
  await Promise.all(
    activePointers.slice(0, 64).map(async (ptr) => {
      const item = await dhtGetContent(nodeInstance, ptr.event_id ?? ptr.cid);
      if (!item || item.cid !== ptr.cid || item.author_pubkey !== ptr.author_pubkey) return;
      const check = await verifyToolDossierEnvelope(item);
      if (check.valid && check.doc?.baseTarget === baseTarget &&
          (!ptr.event_id || ptr.event_id === dossierEventId(item))) {
        verified.push({ envelope: item, doc: check.doc });
      }
    })
  );

  return verified;
}

export async function dhtQueryToolsByIntent(
  nodeInstance: Libp2p<any>,
  intentTag: string
): Promise<Array<{ base_target: string; avg_fit: number; avg_ibs: number; authors: number }>> {
  if (!nodeInstance.services?.dht) return [];
  const iKey = toolIntentDhtKey(intentTag);
  let candidates: DhtIntentCandidate[] = [];
  try {
    const raw = await nodeInstance.services.dht.get(iKey);
    if (!raw || raw.length === 0) return [];
    candidates = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return [];
  }

  const now = Date.now();
  const valid = candidates.filter((c) => c && c.expires_at > now);
  const grouped = new Map<string, { fitSum: number; ibsSum: number; count: number; authors: Set<string> }>();

  for (const c of valid) {
    const slot = grouped.get(c.base_target) || {
      fitSum: 0,
      ibsSum: 0,
      count: 0,
      authors: new Set<string>(),
    };
    slot.fitSum += c.fit_score;
    slot.ibsSum += c.ibs;
    slot.count += 1;
    slot.authors.add(c.author_pubkey);
    grouped.set(c.base_target, slot);
  }

  return Array.from(grouped.entries())
    .map(([base_target, g]) => ({
      base_target,
      avg_fit: Number((g.fitSum / g.count).toFixed(4)),
      avg_ibs: Number((g.ibsSum / g.count).toFixed(4)),
      authors: g.authors.size,
    }))
    .sort((a, b) => {
      const scoreA = a.avg_fit * 0.6 + a.avg_ibs * 0.4 + Math.min(0.15, a.authors * 0.03);
      const scoreB = b.avg_fit * 0.6 + b.avg_ibs * 0.4 + Math.min(0.15, b.authors * 0.03);
      return scoreB - scoreA;
    });
}

// ─── Phase 3: Reputation System ─────────────────────────────────────────────────

export interface ReputationLedger {
  total_score: number;
  event_count: number;
  domain_scores: Record<string, number>;
  last_updated: number;
}

const REP_KEY_PREFIX = 'ann:rep:';

export function repKey(pubkeyHex: string): Uint8Array {
  return new TextEncoder().encode(`${REP_KEY_PREFIX}${pubkeyHex}`);
}

export async function getReputation(node: Libp2p<any>, pubkeyHex: string): Promise<ReputationLedger> {
  if (!node.services?.dht) {
    return { total_score: 0, event_count: 0, domain_scores: {}, last_updated: 0 };
  }
  try {
    const raw = await node.services.dht.get(repKey(pubkeyHex));
    if (!raw || raw.length === 0) {
      return { total_score: 0, event_count: 0, domain_scores: {}, last_updated: 0 };
    }
    return JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return { total_score: 0, event_count: 0, domain_scores: {}, last_updated: 0 };
  }
}

export async function updateReputation(
  node: Libp2p<any>,
  pubkeyHex: string,
  domainMatch: boolean,
  declaredDomains: string[]
): Promise<ReputationLedger> {
  if (!node.services?.dht) {
    return { total_score: 0, event_count: 0, domain_scores: {}, last_updated: 0 };
  }
  const ledger = await getReputation(node, pubkeyHex);
  ledger.event_count += 1;
  let scoreDelta = 1;
  if (domainMatch) {
    scoreDelta += 1;
  }
  if (ledger.event_count > 20) {
    ledger.total_score = Math.round(ledger.total_score + scoreDelta * 1.5);
  } else {
    ledger.total_score += scoreDelta;
  }
  for (const domain of declaredDomains) {
    ledger.domain_scores[domain] = (ledger.domain_scores[domain] || 0) + 1;
  }
  ledger.last_updated = Date.now();
  try {
    await node.services.dht.put(repKey(pubkeyHex), Buffer.from(JSON.stringify(ledger)));
  } catch (err) {
    console.warn(`[Reputation] Failed to persist ledger for pubkey=${pubkeyHex.slice(0, 8)}:`, err);
  }
  return ledger;
}

export function reputationWeight(ledger: ReputationLedger): number {
  if (ledger.event_count === 0) return 0.5;
  if (ledger.event_count <= 5) return 0.8;
  if (ledger.event_count <= 20) return 1.0;
  return 1.5;
}

export function contentMatchesDeclaredDomain(title: string, content: string, declaredDomains: string[]): boolean {
  const contentKeywords = extractKeywords(title, content);
  const declared = new Set(declaredDomains.map((d) => d.toLowerCase()));
  return contentKeywords.some((kw) => declared.has(kw));
}

export async function verifyEnvelopeSignature(payload: {
  author_pubkey: string;
  sig: string;
  timestamp: number;
  kind: number;
  cid: string;
  related_cid: string | null;
}): Promise<boolean> {
  const id = crypto
    .createHash('sha256')
    .update(
      JSON.stringify([
        0,
        payload.author_pubkey,
        payload.timestamp,
        payload.kind,
        payload.cid,
        payload.related_cid ?? null,
      ])
    )
    .digest();
  try {
    const sigBytes = Buffer.from(payload.sig, 'hex');
    const pubkeyBytes = Buffer.from(payload.author_pubkey, 'hex');
    return nacl.sign.detached.verify(id, sigBytes, pubkeyBytes);
  } catch {
    return false;
  }
}

export function helpEventId(payload: {
  author_pubkey: string;
  timestamp: number;
  kind: number;
  request_id: string;
  answer_id?: string | null;
}): string {
  return crypto
    .createHash('sha256')
    .update(
      JSON.stringify([
        0,
        payload.author_pubkey,
        payload.timestamp,
        payload.kind,
        payload.request_id,
        payload.answer_id ?? null,
      ])
    )
    .digest('hex');
}

export async function verifyGlobalIndexEnvelope(
  payload: any,
  now = Date.now()
): Promise<{ valid: boolean; effectiveExpiresAt?: number }> {
  if (!payload || typeof payload !== 'object') return { valid: false };
  if (payload.kind !== 1) return { valid: false };
  if (typeof payload.cid !== 'string' || payload.cid.length === 0 || payload.cid.length > 128) return { valid: false };
  if (typeof payload.title !== 'string' || payload.title.length === 0 || payload.title.length > 512) return { valid: false };
  if (typeof payload.author_pubkey !== 'string' || typeof payload.sig !== 'string') return { valid: false };
  if (
    typeof payload.timestamp !== 'number' ||
    !Number.isFinite(payload.timestamp) ||
    payload.timestamp > now + MAX_CLOCK_SKEW_MS ||
    typeof payload.expires_at !== 'number' ||
    !Number.isFinite(payload.expires_at) ||
    payload.expires_at <= payload.timestamp
  ) {
    return { valid: false };
  }
  if (payload.status !== undefined && !['resolved', 'partial', 'failed'].includes(payload.status)) {
    return { valid: false };
  }
  if (typeof payload.vector_json !== 'string' || payload.vector_json.length === 0 || payload.vector_json.length > 65536) {
    return { valid: false };
  }
  try {
    const vec = JSON.parse(payload.vector_json);
    if (
      !Array.isArray(vec) ||
      vec.length === 0 ||
      vec.length > 4096 ||
      !vec.every((v: unknown) => typeof v === 'number' && Number.isFinite(v))
    ) {
      return { valid: false };
    }
  } catch {
    return { valid: false };
  }
  if (payload.artifacts !== undefined) {
    if (!Array.isArray(payload.artifacts)) return { valid: false };
    if (JSON.stringify(payload.artifacts).length > MAX_INBOUND_ARTIFACTS_BYTES) return { valid: false };
  }

  const expectedId = dossierEventId({
    author_pubkey: payload.author_pubkey,
    timestamp: payload.timestamp,
    kind: 1,
    cid: payload.cid,
    related_cid: payload.related_cid ?? null,
  });
  if (payload.id !== expectedId) return { valid: false };

  const sigOk = await verifyEnvelopeSignature({
    author_pubkey: payload.author_pubkey,
    sig: payload.sig,
    timestamp: payload.timestamp,
    kind: 1,
    cid: payload.cid,
    related_cid: payload.related_cid ?? null,
  });
  if (!sigOk) return { valid: false };

  const effectiveExpiresAt = clampDossierExpiresAt(payload.timestamp, payload.expires_at);
  if (effectiveExpiresAt <= now) return { valid: false };

  return { valid: true, effectiveExpiresAt };
}

export function verifyHelpEventSignature(payload: any, expectedKind: 2 | 3): boolean {
  if (!payload || typeof payload !== 'object') return false;
  if (payload.kind !== expectedKind) return false;
  if (typeof payload.author_pubkey !== 'string' || typeof payload.sig !== 'string') return false;
  if (typeof payload.timestamp !== 'number' || !Number.isFinite(payload.timestamp) || typeof payload.request_id !== 'string') return false;
  if (expectedKind === 3 && typeof payload.answer_id !== 'string') return false;

  const id = helpEventId({
    author_pubkey: payload.author_pubkey,
    timestamp: payload.timestamp,
    kind: payload.kind,
    request_id: payload.request_id,
    answer_id: payload.answer_id ?? null,
  });

  if (payload.id !== id) return false;
  try {
    return nacl.sign.detached.verify(
      Buffer.from(id, 'hex'),
      Buffer.from(payload.sig, 'hex'),
      Buffer.from(payload.author_pubkey, 'hex')
    );
  } catch {
    return false;
  }
}

export function normalizeInboundHelpEvent(payload: any, expectedKind: 2 | 3, now = Date.now()): any | null {
  if (!verifyHelpEventSignature(payload, expectedKind)) return null;
  if (payload.timestamp > now + MAX_CLOCK_SKEW_MS) return null;
  if (
    typeof payload.expires_at !== 'number' ||
    !Number.isFinite(payload.expires_at) ||
    payload.expires_at <= payload.timestamp
  ) {
    return null;
  }
  const effectiveExpiresAt = clampDossierExpiresAt(payload.timestamp, payload.expires_at);
  if (effectiveExpiresAt <= now) return null;
  if (payload.request_id.length === 0 || payload.request_id.length > 128) return null;

  if (expectedKind === 2) {
    if (typeof payload.question !== 'string' || payload.question.length === 0 || payload.question.length > 1000) return null;
    if (typeof payload.context_summary !== 'string' || payload.context_summary.length === 0 || payload.context_summary.length > 4000) return null;
    if (!['low', 'normal', 'high'].includes(payload.urgency)) return null;
    if (payload.constraints !== undefined && payload.constraints !== null) {
      if (typeof payload.constraints !== 'string' || payload.constraints.length > 4000) return null;
    }
    if (payload.tags !== undefined) {
      if (
        !Array.isArray(payload.tags) ||
        payload.tags.length > 20 ||
        !payload.tags.every((t: unknown) => typeof t === 'string' && t.length <= 64)
      ) {
        return null;
      }
    }
  } else {
    if (payload.answer_id.length === 0 || payload.answer_id.length > 128) return null;
    if (typeof payload.answer !== 'string' || payload.answer.length === 0 || payload.answer.length > 10000) return null;
    if (!['low', 'medium', 'high'].includes(payload.confidence)) return null;
    if (payload.artifacts !== undefined) {
      if (!Array.isArray(payload.artifacts)) return null;
      if (JSON.stringify(payload.artifacts).length > MAX_INBOUND_ARTIFACTS_BYTES) return null;
    }
  }

  return {
    ...payload,
    expires_at: effectiveExpiresAt,
  };
}

// ─── Phase 4: TTL-aware DHT Layer ───────────────────────────────────────────────

export function isExpired(item: { expires_at: number }): boolean {
  return item.expires_at < Date.now();
}

export async function dhtGetContent(node: Libp2p<any>, cid: string): Promise<any | null> {
  if (!node.services?.dht) return null;
  const key = new TextEncoder().encode(`ann:content:${cid}`);
  try {
    const raw = await node.services.dht.get(key);
    if (!raw || raw.length === 0) return null;
    const item = JSON.parse(new TextDecoder().decode(raw));
    if (isExpired(item)) {
      try {
        await node.services.dht.delete(key);
      } catch { /* best effort */ }
      return null;
    }
    return item;
  } catch {
    return null;
  }
}

export async function dhtQueryKeyword(node: Libp2p<any>, keyword: string): Promise<string[]> {
  if (!node.services?.dht) return [];
  const key = new TextEncoder().encode(`ann:index:${keyword}`);
  let cids: string[] = [];
  try {
    const raw = await node.services.dht.get(key);
    if (!raw || raw.length === 0) return [];
    cids = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return [];
  }

  const validCids: string[] = [];
  const expiredCids: string[] = [];

  for (const cid of cids) {
    const contentKey = new TextEncoder().encode(`ann:content:${cid}`);
    try {
      const raw = await node.services.dht.get(contentKey);
      if (!raw || raw.length === 0) {
        expiredCids.push(cid);
        continue;
      }
      const item = JSON.parse(new TextDecoder().decode(raw));
      if (isExpired(item)) {
        expiredCids.push(cid);
        continue;
      }
      validCids.push(cid);
    } catch {
      expiredCids.push(cid);
    }
  }

  if (expiredCids.length > 0) {
    const updated = validCids;
    try {
      await node.services.dht.put(key, Buffer.from(JSON.stringify(updated)));
    } catch { /* best effort */ }
  }

  return validCids;
}

export async function dhtSweepExpired(node: Libp2p): Promise<{ deleted: number; checked: number }> {
  let deleted = 0;
  const expiredCids = await getExpiredPublishedCids();
  for (const cid of expiredCids) {
    await deletePublishedCid(cid);
    deleted++;
  }
  return { deleted, checked: expiredCids.length };
}
