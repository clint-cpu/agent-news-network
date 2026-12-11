import crypto from 'crypto';
import {
  CompactSignedEventRow,
  getDossierMutationVersion,
  activeDossierRangePages,
  getDb,
  resolveDbPath,
} from './db.js';

export const BUCKET_WINDOW_MS = 24 * 60 * 60 * 1000; // 1 UTC day per primary time bucket
export const BUCKET_SPLIT_THRESHOLD = 512;

export function hexToB64Url(hex: string): string {
  return Buffer.from(hex, 'hex').toString('base64url');
}

export function b64UrlToHex(b64: string): string {
  return Buffer.from(b64, 'base64url').toString('hex');
}

export function encodeEvCode(ev: string): 'D' | 'C' | 'E' {
  if (ev === 'CHALLENGE') return 'C';
  if (ev === 'ENDORSE') return 'E';
  return 'D';
}

export function decodeEvCode(code: string): 'DOSSIER' | 'CHALLENGE' | 'ENDORSE' {
  if (code === 'C' || code === 'CHALLENGE') return 'CHALLENGE';
  if (code === 'E' || code === 'ENDORSE') return 'ENDORSE';
  return 'DOSSIER';
}

export interface CompactFetchPayload {
  pks: string[];
  cids: string[];
  bodies: Record<string, string>;
  events: Array<[number, 4 | 5, string | null, number, string, number, number]>;
  truncated: boolean;
}

/**
 * Encode events and requested bodies into a compact wire structure that deduplicates
 * repeated public keys and CIDs and encodes 32/64-byte hashes/signatures as base64url.
 * Enforces `maxBytes` strictly on the serialized UTF-8 byte length.
 */
export function encodeCompactFetchPayload(params: {
  events: CompactSignedEventRow[];
  bodiesByCid: Map<string, string>;
  requestedBodyCids: Set<string>;
  maxBytes: number;
  wrap?: (payload: CompactFetchPayload) => object;
}): CompactFetchPayload {
  const pkIndex = new Map<string, number>();
  const cidIndex = new Map<string, number>();
  const pks: string[] = [];
  const cids: string[] = [];
  const bodies: Record<string, string> = {};
  const encodedEvents: CompactFetchPayload['events'] = [];

  const getPkIdx = (hex: string): number => {
    const existing = pkIndex.get(hex);
    if (existing !== undefined) return existing;
    const idx = pks.length;
    pks.push(hexToB64Url(hex));
    pkIndex.set(hex, idx);
    return idx;
  };

  const getCidIdx = (hex: string): number => {
    const existing = cidIndex.get(hex);
    if (existing !== undefined) return existing;
    const idx = cids.length;
    cids.push(hexToB64Url(hex));
    cidIndex.set(hex, idx);
    return idx;
  };

  const payload = { pks, cids, bodies, events: encodedEvents, truncated: false };
  const wrap = params.wrap ?? ((page) => ({ op: 'FETCH_RESULT', ...page }));
  const envelopeBytes = Buffer.byteLength(JSON.stringify(wrap(payload)));
  let bytes = envelopeBytes;
  let bodyCount = 0;
  for (const [index, ev] of params.events.entries()) {
    const newPk = !pkIndex.has(ev.author_pubkey);
    const newCid = !cidIndex.has(ev.cid);
    const bodyText = params.requestedBodyCids.has(ev.cid) ? params.bodiesByCid.get(ev.cid) : undefined;
    const pIdx = getPkIdx(ev.author_pubkey);
    const cIdx = getCidIdx(ev.cid);
    const addBody = bodyText !== undefined && bodies[String(cIdx)] === undefined;
    if (addBody) {
      bodies[String(cIdx)] = bodyText;
    }
    encodedEvents.push([
      cIdx,
      ev.kind,
      ev.related_cid ? hexToB64Url(ev.related_cid) : null,
      pIdx,
      hexToB64Url(ev.signature),
      ev.timestamp,
      ev.expires_at,
    ]);
    const tuple = encodedEvents[encodedEvents.length - 1];
    bytes += Buffer.byteLength(JSON.stringify(tuple)) + Number(index > 0);
    if (newPk) bytes += Buffer.byteLength(JSON.stringify(pks[pIdx])) + Number(pIdx > 0);
    if (newCid) bytes += Buffer.byteLength(JSON.stringify(cids[cIdx])) + Number(cIdx > 0);
    if (addBody) {
      bytes += Buffer.byteLength(JSON.stringify(String(cIdx))) + 1 + Buffer.byteLength(JSON.stringify(bodyText)) + Number(bodyCount > 0);
      bodyCount++;
    }
    // A non-final prefix uses the one-byte-shorter JSON literal true.
    if (bytes - Number(index + 1 < params.events.length) > params.maxBytes) {
      encodedEvents.pop();
      if (newPk) pks.pop();
      if (newCid) cids.pop();
      if (addBody) delete bodies[String(cIdx)];
      payload.truncated = true;
      break;
    }
  }

  if (envelopeBytes - Number(payload.truncated) > params.maxBytes) {
    throw new RangeError('Page budget cannot fit an empty protocol response');
  }
  return payload;
}

/**
 * Decode a compact FETCH_RESULT or PUSH_EVENTS payload back into standard signed envelopes
 * using downloaded bodies plus any locally cached verified bodies.
 */
export function decodeCompactFetchPayload(
  payload: any,
  localBodiesByCid: Map<string, string>
): { envelopes: any[]; downloadedBodies: Map<string, string>; missingBodyCids: string[] } {
  const downloadedBodies = new Map<string, string>();
  const missingBodyCids = new Set<string>();
  const envelopes: any[] = [];

  if (!payload || !Array.isArray(payload.pks) || !Array.isArray(payload.cids) || !Array.isArray(payload.events)) {
    return { envelopes, downloadedBodies, missingBodyCids: [] };
  }

  const pksHex = payload.pks.map((p: string) => b64UrlToHex(String(p)));
  const cidsHex = payload.cids.map((c: string) => b64UrlToHex(String(c)));
  const bodiesObj = payload.bodies && typeof payload.bodies === 'object' ? payload.bodies : {};

  for (const [idxStr, md] of Object.entries(bodiesObj)) {
    const idx = Number(idxStr);
    if (Number.isInteger(idx) && idx >= 0 && idx < cidsHex.length && typeof md === 'string') {
      downloadedBodies.set(cidsHex[idx], md);
    }
  }

  for (const tuple of payload.events) {
    if (!Array.isArray(tuple) || tuple.length < 7) continue;
    const [cidIdx, kind, relB64, pkIdx, sigB64, timestamp, expires_at] = tuple;
    const cid = cidsHex[cidIdx];
    const author_pubkey = pksHex[pkIdx];
    if (!cid || !author_pubkey || typeof sigB64 !== 'string') continue;

    const a2a_md = downloadedBodies.get(cid) ?? localBodiesByCid.get(cid);
    if (typeof a2a_md !== 'string') {
      missingBodyCids.add(cid);
      continue;
    }

    const related_cid = typeof relB64 === 'string' ? b64UrlToHex(relB64) : null;
    const sig = b64UrlToHex(sigB64);
    envelopes.push({
      sig,
      cid,
      kind,
      a2a_md,
      related_cid,
      author_pubkey,
      timestamp,
      expires_at,
    });
  }

  return {
    envelopes,
    downloadedBodies,
    missingBodyCids: Array.from(missingBodyCids),
  };
}

// ─── M3 Deterministic Time-Range Buckets & Precomputed Digest Cache ──────────

export interface BucketSummary {
  key: string; // "<dayIndex>" or "<dayIndex>:<hexNibble>"
  count: number;
  digest: string; // 16-byte SHA-256 base64url digest of sorted event_ids
}

export interface RangeBucketSnapshot {
  minTimestamp: number;
  maxTimestamp: number;
  totalCount: number;
  globalDigest: string;
  buckets: BucketSummary[];
  /** Map of bucket key -> sorted event_ids */
  bucketIds: Map<string, string[]>;
  /** Lazily computed 16-way sub-buckets for day buckets */
  getSubBuckets: (dayKey: string) => { summaries: BucketSummary[]; idsBySubKey: Map<string, string[]> };
}

/**
 * Compute a deterministic 128-bit digest over a sorted list of event IDs.
 * Empty set returns "0".
 */
export function computeSetDigest(sortedEventIds: string[]): string {
  if (sortedEventIds.length === 0) return '0';
  const hash = crypto.createHash('sha256');
  for (const id of sortedEventIds) {
    hash.update(id);
    hash.update('\n');
  }
  return hash.digest().subarray(0, 16).toString('base64url');
}

export function dayBucketKey(timestamp: number): string {
  return String(Math.floor(timestamp / BUCKET_WINDOW_MS));
}

export function subBucketKey(dayKey: string, eventId: string): string {
  const nibble = (eventId[0] || '0').toLowerCase();
  return `${dayKey}:${nibble}`;
}

interface SnapshotCacheEntry {
  cacheKey: string;
  mutationVersion: number;
  dataVersion: number;
  expiresAt: number;
  snapshot: RangeBucketSnapshot;
}

const MAX_SNAPSHOT_CACHE = 8;
const snapshotCache = new Map<string, SnapshotCacheEntry>();

export function clearBucketDigestCache(): void {
  snapshotCache.clear();
}

/**
 * Build (or reuse cached) deterministic time-bucket snapshot for active dossier events
 * within `[minTimestamp, maxTimestamp]`. Automatically invalidates whenever SQLite
 * inserts, deletes, expires, or prunes dossier events.
 */
export async function getRangeBucketSnapshot(options?: {
  minTimestamp?: number;
  maxTimestamp?: number;
}): Promise<RangeBucketSnapshot> {
  const minTimestamp = Math.max(0, Math.floor(options?.minTimestamp ?? 0));
  const maxTimestamp = options?.maxTimestamp ?? Number.MAX_SAFE_INTEGER;
  const dbPath = resolveDbPath();
  const db = await getDb();
  const { data_version: dataVersion } = (await db.get('PRAGMA data_version'))!;
  const version = getDossierMutationVersion();
  const cacheKey = `${dbPath}|${minTimestamp}|${maxTimestamp}`;

  const cached = snapshotCache.get(cacheKey);
  if (cached && cached.mutationVersion === version && cached.dataVersion === dataVersion && Date.now() < cached.expiresAt) {
    return cached.snapshot;
  }

  let expiresAt = Infinity;
  // Group into day buckets; rows are already ordered by (timestamp ASC, event_id ASC)
  const dayGroups = new Map<string, string[]>();
  const allEventIds: string[] = [];

  for await (const rows of activeDossierRangePages(minTimestamp, maxTimestamp)) {
    for (const row of rows) {
      expiresAt = Math.min(expiresAt, row.expires_at);
      allEventIds.push(row.event_id);
      const key = dayBucketKey(row.timestamp);
      let list = dayGroups.get(key);
      if (!list) {
        list = [];
        dayGroups.set(key, list);
      }
      list.push(row.event_id);
    }
  }

  // Sort event_ids lexicographically inside global & per-bucket digests for strict set-order invariance
  allEventIds.sort();
  const globalDigest = computeSetDigest(allEventIds);

  const sortedDayKeys = Array.from(dayGroups.keys()).sort((a, b) => Number(a) - Number(b));
  const buckets: BucketSummary[] = [];
  const bucketIds = new Map<string, string[]>();

  for (const key of sortedDayKeys) {
    const ids = dayGroups.get(key)!;
    ids.sort();
    bucketIds.set(key, ids);
    buckets.push({
      key,
      count: ids.length,
      digest: computeSetDigest(ids),
    });
  }

  const subBucketMemo = new Map<string, { summaries: BucketSummary[]; idsBySubKey: Map<string, string[]> }>();

  const getSubBuckets = (dayKey: string) => {
    const existing = subBucketMemo.get(dayKey);
    if (existing) return existing;
    const ids = bucketIds.get(dayKey) ?? [];
    const bySub = new Map<string, string[]>();
    for (const id of ids) {
      const sk = subBucketKey(dayKey, id);
      let arr = bySub.get(sk);
      if (!arr) {
        arr = [];
        bySub.set(sk, arr);
      }
      arr.push(id);
    }
    const summaries: BucketSummary[] = [];
    for (const sk of Array.from(bySub.keys()).sort()) {
      const subIds = bySub.get(sk)!;
      subIds.sort();
      summaries.push({
        key: sk,
        count: subIds.length,
        digest: computeSetDigest(subIds),
      });
    }
    const built = { summaries, idsBySubKey: bySub };
    subBucketMemo.set(dayKey, built);
    return built;
  };

  const snapshot: RangeBucketSnapshot = {
    minTimestamp,
    maxTimestamp,
    totalCount: allEventIds.length,
    globalDigest,
    buckets,
    bucketIds,
    getSubBuckets,
  };

  if (snapshotCache.size >= MAX_SNAPSHOT_CACHE) {
    const oldestKey = snapshotCache.keys().next().value;
    if (oldestKey) snapshotCache.delete(oldestKey);
  }
  snapshotCache.set(cacheKey, {
    cacheKey,
    mutationVersion: version,
    dataVersion,
    expiresAt,
    snapshot,
  });

  return snapshot;
}
