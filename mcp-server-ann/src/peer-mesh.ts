import fs from 'fs';
import os from 'os';
import path from 'path';
import type { Libp2p } from 'libp2p';

export const PEER_CACHE_FILE = 'peer-cache.json';
export const MAX_CACHED_PEERS = 256;
export const PEER_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

export interface CachedPeerRecord {
  peerId: string;
  multiaddrs: string[];
  lastSeen: number;
  successCount: number;
  isDirect: boolean;
}

function getIdentityDir(): string {
  return process.env.ANN_IDENTITY_DIR || path.join(os.homedir(), '.ann');
}

export function getPeerCachePath(): string {
  return path.join(getIdentityDir(), PEER_CACHE_FILE);
}

/**
 * Validate whether a multiaddr is suitable for persisting into the ordinary peer address book.
 * Filters out ephemeral circuit-relay hops, wildcard 0.0.0.0/:: listeners, and (unless opted-in for local testing) loopback/link-local addresses.
 */
export function normalizeCacheableMultiaddr(
  rawAddr: string,
  peerId: string,
  allowLoopback = process.env.ANN_ALLOW_LOCAL_PEER_CACHE === 'true'
): string | null {
  const addr = String(rawAddr || '').trim();
  if (!addr) return null;
  if (addr.includes('/p2p-circuit')) return null;
  if (addr.includes('/ip4/0.0.0.0/') || addr.includes('/ip6/::/')) return null;
  if (/\/tcp\/0(\/|$)/.test(addr)) return null;

  if (!allowLoopback) {
    if (
      addr.includes('/ip4/127.') ||
      addr.includes('/ip6/::1/') ||
      /\/ip6\/fe80:/i.test(addr)
    ) {
      return null;
    }
  }

  if (addr.includes('/p2p/')) {
    return addr;
  }
  return `${addr}/p2p/${peerId}`;
}

export function loadPeerCache(cachePath = getPeerCachePath(), now = Date.now()): CachedPeerRecord[] {
  try {
    if (!fs.existsSync(cachePath)) return [];
    const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item) =>
        item &&
        typeof item.peerId === 'string' &&
        Array.isArray(item.multiaddrs) &&
        item.multiaddrs.length > 0 &&
        typeof item.lastSeen === 'number' &&
        now - item.lastSeen <= PEER_CACHE_TTL_MS
    );
  } catch {
    return [];
  }
}

export function savePeerCache(
  records: CachedPeerRecord[],
  cachePath = getPeerCachePath()
): CachedPeerRecord[] {
  const trimmed = [...records]
    .sort((a, b) => {
      if (a.isDirect !== b.isDirect) return a.isDirect ? -1 : 1;
      return b.lastSeen - a.lastSeen || b.successCount - a.successCount;
    })
    .slice(0, MAX_CACHED_PEERS);

  const dir = path.dirname(cachePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(cachePath, JSON.stringify(trimmed, null, 2), 'utf8');
  try {
    fs.chmodSync(cachePath, 0o600);
  } catch {
    // Best-effort permissions on non-POSIX platforms
  }
  return trimmed;
}

/**
 * Record or refresh an ordinary dialable peer in ~/.ann/peer-cache.json.
 */
export function recordConnectedPeer(params: {
  peerId: string;
  multiaddrs: string[];
  isDirect?: boolean;
  allowLoopback?: boolean;
  now?: number;
}): CachedPeerRecord[] {
  const now = params.now ?? Date.now();
  const normalized = Array.from(
    new Set(
      params.multiaddrs
        .map((a) => normalizeCacheableMultiaddr(a, params.peerId, params.allowLoopback))
        .filter((a): a is string => Boolean(a))
    )
  ).slice(0, 8);

  if (normalized.length === 0) {
    return loadPeerCache(getPeerCachePath(), now);
  }

  const current = loadPeerCache(getPeerCachePath(), now);
  const byPeer = new Map<string, CachedPeerRecord>(current.map((r) => [r.peerId, r]));
  const prev = byPeer.get(params.peerId);

  const mergedAddrs = Array.from(new Set([...normalized, ...(prev?.multiaddrs ?? [])])).slice(0, 8);
  byPeer.set(params.peerId, {
    peerId: params.peerId,
    multiaddrs: mergedAddrs,
    lastSeen: now,
    successCount: (prev?.successCount ?? 0) + 1,
    isDirect: Boolean(params.isDirect ?? prev?.isDirect ?? true),
  });

  return savePeerCache(Array.from(byPeer.values()));
}

export function shuffleArray<T>(items: T[]): T[] {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/**
 * Sample dialable multiaddrs of known ordinary peers from peer-cache.json.
 * Uses randomized selection across recent high-quality peers so clients distribute load evenly across the mesh.
 */
export function getCachedPeerMultiaddrs(limit = 12, now = Date.now()): string[] {
  const records = loadPeerCache(getPeerCachePath(), now);
  if (records.length === 0) return [];

  // Take top candidate pool (up to 3x limit), shuffle to avoid herd behavior, then flatten top multiaddr per peer
  const candidatePool = shuffleArray(records.slice(0, Math.max(limit * 3, 24))).slice(0, limit);
  const addrs: string[] = [];
  for (const peer of candidatePool) {
    for (const ma of peer.multiaddrs.slice(0, 2)) {
      addrs.push(ma);
    }
  }
  return Array.from(new Set(addrs));
}

/**
 * Attach lifecycle listeners to automatically populate ~/.ann/peer-cache.json
 * whenever this agent connects to or identifies reachable peers on the P2P mesh.
 */
export function attachPeerMeshListeners(nodeInstance: Libp2p<any>): void {
  const selfId = nodeInstance.peerId?.toString?.();

  const harvestPeer = async (peerIdObj: any) => {
    try {
      const peerId = peerIdObj?.toString?.();
      if (!peerId || peerId === selfId) return;

      const conns = nodeInstance.getConnections?.(peerIdObj) ?? [];
      const rawAddrs: string[] = [];
      let hasDirect = false;

      for (const conn of conns) {
        const ma = conn.remoteAddr?.toString?.();
        if (ma) {
          rawAddrs.push(ma);
          if (!ma.includes('/p2p-circuit') && !conn.limits) {
            hasDirect = true;
          }
        }
      }

      if (nodeInstance.peerStore?.get) {
        try {
          const peerData = await nodeInstance.peerStore.get(peerIdObj);
          for (const a of peerData?.addresses ?? []) {
            const ma = a?.multiaddr?.toString?.();
            if (ma) rawAddrs.push(ma);
          }
        } catch {
          // Peer might not be in peerStore yet
        }
      }

      if (rawAddrs.length > 0) {
        recordConnectedPeer({
          peerId,
          multiaddrs: rawAddrs,
          isDirect: hasDirect,
        });
      }
    } catch {
      // Non-fatal harvest failure
    }
  };

  nodeInstance.addEventListener?.('peer:connect', (evt: any) => {
    void harvestPeer(evt.detail);
  });

  nodeInstance.addEventListener?.('peer:identify', (evt: any) => {
    void harvestPeer(evt.detail?.peerId);
  });
}
