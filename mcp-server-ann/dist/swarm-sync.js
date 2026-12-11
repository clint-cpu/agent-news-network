import { lpStream } from '@libp2p/utils';
import { CID } from 'multiformats/cid';
import { sha256 } from 'multiformats/hashes/sha2';
import { RibltDecoder, RibltEncoder } from 'distillate/riblt';
import { normalizeEnv, normalizeIntentTag, normalizeTargetUid, } from './a2a-md.js';
import { deleteSyncCursor, dossierEventId, getDossierBodiesByCids, getDossierEventsByIds, getKnownDossierEventIds, getSyncCursor, getToolDossierEnvelopesByCids, getToolDossierEnvelopesByIntent, getToolDossierEnvelopesByTarget, insertToolDossiersBatch, listActiveDossierCids, listDistinctSeededTargetsAndIntents, listDossierManifestByIntent, listDossierManifestByTarget, saveSyncCursor, } from './db.js';
import { loadOrGenerateIdentity } from './identity.js';
import { shuffleArray } from './peer-mesh.js';
import { b64UrlToHex, BUCKET_SPLIT_THRESHOLD, decodeCompactFetchPayload, decodeEvCode, encodeCompactFetchPayload, encodeEvCode, getRangeBucketSnapshot, hexToB64Url, } from './sync-buckets.js';
export const SWARM_SYNC_PROTOCOL = '/ann/dossier-sync/1.0.0';
export const SWARM_SYNC_PROTOCOL_V1_1 = '/ann/dossier-sync/1.1.0';
const RAW_CODEC = 0x55;
const MAX_STREAM_FRAME_BYTES = 2 * 1024 * 1024;
const MAX_RIBLT_ROUNDS = 14;
const MAX_ENVELOPES_PER_BATCH = 64;
const MAX_DOSSIER_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const DIRECT_PAGE_BYTES = 48 * 1024; // 48 KiB direct page cap
export const RELAY_PAGE_BYTES = 32 * 1024; // 32 KiB relayed page cap
export const RELAY_CONN_SAFE_BYTES = 104 * 1024; // Safe ceiling below 128 KiB Circuit Relay v2 limit
export const DIRECT_CONN_SAFE_BYTES = 2 * 1024 * 1024;
const DEFAULT_QUERY_MAX_EVENTS = 256;
const DEFAULT_QUERY_MAX_BYTES = 512 * 1024;
function createByteTrackedStream(stream, timeoutMs = 6000) {
    const lp = lpStream(stream, { maxDataLength: MAX_STREAM_FRAME_BYTES });
    const tracker = {
        lp,
        txBytes: 0,
        rxBytes: 0,
        async write(msg) {
            const encoded = new TextEncoder().encode(JSON.stringify(msg));
            await lp.write(encoded, { signal: AbortSignal.timeout(timeoutMs) });
            tracker.txBytes += encoded.byteLength;
            return encoded.byteLength;
        },
        async read() {
            const bytes = await lp.read({ signal: AbortSignal.timeout(timeoutMs) });
            const raw = bytes.subarray();
            tracker.rxBytes += raw.byteLength;
            return {
                msg: JSON.parse(new TextDecoder().decode(raw)),
                bytes: raw.byteLength,
            };
        },
    };
    return tracker;
}
export function isLimitedPeerConnection(nodeInstance, remotePeer) {
    try {
        const targetStr = remotePeer?.toString?.() ?? '';
        if (targetStr.includes('/p2p-circuit'))
            return true;
        const conns = nodeInstance.getConnections?.(remotePeer) ?? [];
        if (conns.length === 0)
            return false;
        return conns.every((c) => Boolean(c?.limits) || String(c?.remoteAddr || '').includes('/p2p-circuit'));
    }
    catch {
        return false;
    }
}
/**
 * Derive a deterministic CIDv1 routing beacon for a canonical tool URI or job-intent tag.
 * Peers holding verified dossiers announce `contentRouting.provide(cid)` on this beacon
 * instead of mutating a shared DHT array value.
 */
export async function deriveRoutingCid(namespace, rawKey) {
    const normalized = namespace === 'tool'
        ? normalizeTargetUid(rawKey).baseTarget
        : normalizeIntentTag(rawKey);
    const bytes = new TextEncoder().encode(`ann:v2.2:${namespace}:${normalized}`);
    const digest = await sha256.digest(bytes);
    return CID.createV1(RAW_CODEC, digest);
}
/**
 * Transport-agnostic RIBLT (Rateless Invertible Bloom Lookup Table) set reconciliation helper.
 * Proves & tests exact O(|A Δ B|) convergence without full-list transmission.
 */
export function reconcileSetsInMemory(setA, setB, seed = 0x414e4e32) {
    const uniqueA = Array.from(new Set(setA));
    const uniqueB = Array.from(new Set(setB));
    if (uniqueA.length === 0) {
        return { missingOnA: uniqueB, missingOnB: [], framesSent: 0, bytesSent: 0 };
    }
    if (uniqueB.length === 0) {
        return { missingOnA: [], missingOnB: uniqueA, framesSent: 0, bytesSent: 0 };
    }
    const encoder = RibltEncoder.from(uniqueA, { seed });
    const decoder = RibltDecoder.from(uniqueB, { seed });
    let framesSent = 0;
    let bytesSent = 0;
    let batchSize = 16;
    while (!decoder.decoded && framesSent < MAX_RIBLT_ROUNDS) {
        const frame = encoder.take(batchSize);
        framesSent += 1;
        bytesSent += frame.byteLength;
        const ok = decoder.push(frame);
        if (ok)
            break;
        batchSize = Math.min(512, batchSize * 2);
    }
    if (!decoder.decoded) {
        throw new Error(`RIBLT failed to converge within ${MAX_RIBLT_ROUNDS} rateless frames`);
    }
    const missingOnA = decoder.local();
    const remoteHashes = new Set(decoder.remote());
    const missingOnB = [];
    if (remoteHashes.size > 0) {
        for (const key of uniqueA) {
            if (remoteHashes.has(RibltDecoder.hashOf(key, seed))) {
                missingOnB.push(key);
            }
        }
    }
    return { missingOnA, missingOnB, framesSent, bytesSent };
}
/**
 * Announce this peer as a BitTorrent-style seeder (Provider) for a tool and its positive job-fit intents.
 */
export async function announceDossierSeed(nodeInstance, doc) {
    if (!nodeInstance?.contentRouting?.provide)
        return;
    const tasks = [];
    const provideSafe = async (cidPromise) => {
        try {
            const cid = await cidPromise;
            await nodeInstance.contentRouting.provide(cid, {
                signal: AbortSignal.timeout(4000),
            });
        }
        catch {
            // Best-effort when mesh has 0 DHT peers yet
        }
    };
    tasks.push(provideSafe(deriveRoutingCid('tool', doc.baseTarget)));
    for (const f of (doc.fit || []).filter((x) => x.polarity === '+' && x.score >= 0.6).slice(0, 6)) {
        tasks.push(provideSafe(deriveRoutingCid('intent', f.intent)));
    }
    await Promise.allSettled(tasks);
}
/**
 * Re-announce local SQLite dossiers as Provider records after node startup or periodic healing.
 */
export async function reseedLocalDossiers(nodeInstance) {
    const summary = await listDistinctSeededTargetsAndIntents(128);
    if (!nodeInstance?.contentRouting?.provide) {
        return {
            targets: summary.targets.length,
            intents: summary.intents.length,
            totalDossiers: summary.totalDossiers,
        };
    }
    const cids = await Promise.all([
        ...summary.targets.slice(0, 64).map((t) => deriveRoutingCid('tool', t)),
        ...summary.intents.slice(0, 64).map((i) => deriveRoutingCid('intent', i)),
    ]);
    // Provide in small batches to avoid overwhelming fresh connections
    for (let i = 0; i < cids.length; i += 8) {
        const batch = cids.slice(i, i + 8);
        await Promise.allSettled(batch.map((cid) => nodeInstance.contentRouting
            .provide(cid, { signal: AbortSignal.timeout(3000) })
            .catch(() => { })));
    }
    return {
        targets: summary.targets.length,
        intents: summary.intents.length,
        totalDossiers: summary.totalDossiers,
    };
}
/**
 * Verify incoming signed envelopes from peers, merge valid ones into SQLite (CRDT Set Union),
 * and optionally join the seeder swarm for newly learned tools.
 */
export async function ingestSwarmEnvelopes(nodeInstance, envelopes, verifyFn, reseedNew = true, verifiedIds = new Set(), maxBatch = MAX_ENVELOPES_PER_BATCH) {
    if (!Array.isArray(envelopes) || envelopes.length === 0)
        return [];
    const localPubkey = loadOrGenerateIdentity().publicKey;
    const now = Date.now();
    const accepted = [];
    const rowsToInsert = [];
    for (const env of envelopes.slice(0, maxBatch)) {
        if (!env || typeof env !== 'object')
            continue;
        if (typeof env.timestamp !== 'number' ||
            !Number.isFinite(env.timestamp) ||
            typeof env.expires_at !== 'number' ||
            !Number.isFinite(env.expires_at)) {
            continue;
        }
        const clampedExpiresAt = Math.min(env.expires_at, env.timestamp + MAX_DOSSIER_TTL_MS);
        if (clampedExpiresAt <= now)
            continue;
        const eventId = dossierEventId(env);
        if (verifiedIds.has(eventId))
            continue;
        const check = await verifyFn(env);
        if (!check.valid || !check.doc)
            continue;
        const effectiveExpiresAt = check.effectiveExpiresAt ?? clampedExpiresAt;
        if (effectiveExpiresAt <= now)
            continue;
        verifiedIds.add(eventId);
        const doc = check.doc;
        const envParsed = normalizeEnv(doc.env);
        // A forwarded weight is unsigned. Unrated signers start at the unknown-author weight.
        rowsToInsert.push({
            cid: env.cid,
            kind: env.kind,
            ev: doc.ev,
            target: doc.target,
            base_target: doc.baseTarget,
            env: doc.env,
            harness: envParsed.harness,
            verdict: doc.verdict,
            ibs: doc.ibs,
            samples: doc.samples,
            intents: doc.fit.filter((f) => f.polarity === '+').map((f) => f.intent),
            a2a_md: env.a2a_md,
            related_cid: env.related_cid ?? null,
            author_pubkey: env.author_pubkey,
            signature: env.sig,
            rep_weight: 0.5,
            timestamp: env.timestamp,
            expires_at: effectiveExpiresAt,
        });
        accepted.push({
            envelope: { ...env, id: eventId, expires_at: effectiveExpiresAt },
            doc,
        });
    }
    if (rowsToInsert.length > 0) {
        await insertToolDossiersBatch(rowsToInsert, { localAuthorPubkey: localPubkey });
        if (reseedNew && nodeInstance) {
            const seenTargets = new Set();
            for (const { doc } of accepted) {
                if (!seenTargets.has(doc.baseTarget)) {
                    seenTargets.add(doc.baseTarget);
                    void announceDossierSeed(nodeInstance, doc);
                }
            }
        }
    }
    return accepted;
}
async function writeJsonMsg(lp, msg) {
    await lp.write(new TextEncoder().encode(JSON.stringify(msg)), {
        signal: AbortSignal.timeout(6000),
    });
}
async function readJsonMsg(lp) {
    const bytes = await lp.read({ signal: AbortSignal.timeout(6000) });
    return JSON.parse(new TextDecoder().decode(bytes.subarray()));
}
function getBucketIdsFromSnapshot(snap, bucketKey) {
    if (bucketKey.includes(':')) {
        const dayKey = bucketKey.split(':')[0];
        return snap.getSubBuckets(dayKey).idsBySubKey.get(bucketKey) ?? [];
    }
    return snap.bucketIds.get(bucketKey) ?? [];
}
/**
 * Register both `/ann/dossier-sync/1.0.0` (legacy compatible) and `/ann/dossier-sync/1.1.0`
 * (M2 manifest + on-demand body fetch, M3 bucketed event-ID reconciliation) handlers.
 */
export function registerSwarmSyncProtocol(nodeInstance, verifyFn, options) {
    if (!nodeInstance?.handle)
        return;
    // ── v1.0.0 Legacy Handler ──────────────────────────────────────────────────
    void nodeInstance.handle(SWARM_SYNC_PROTOCOL, async (stream) => {
        const lp = lpStream(stream, { maxDataLength: MAX_STREAM_FRAME_BYTES });
        try {
            const req = await readJsonMsg(lp);
            if (!req || typeof req !== 'object')
                return;
            if (req.op === 'PULL_BY_TARGET' && typeof req.base_target === 'string') {
                const baseTarget = normalizeTargetUid(req.base_target).baseTarget;
                const envelopes = await getToolDossierEnvelopesByTarget(baseTarget, MAX_ENVELOPES_PER_BATCH);
                await writeJsonMsg(lp, { op: 'PULL_RESULT', envelopes });
                return;
            }
            if (req.op === 'PULL_BY_INTENT' && typeof req.intent === 'string') {
                const intent = normalizeIntentTag(req.intent);
                const envelopes = await getToolDossierEnvelopesByIntent(intent, MAX_ENVELOPES_PER_BATCH);
                await writeJsonMsg(lp, { op: 'PULL_RESULT', envelopes });
                return;
            }
            if (req.op === 'RIBLT_INIT') {
                const localCids = await listActiveDossierCids(5000);
                const seed = (Number(req.seed) >>> 0) || 0x414e4e32;
                if (req.empty === true) {
                    const envelopes = await getToolDossierEnvelopesByCids(localCids.slice(0, MAX_ENVELOPES_PER_BATCH));
                    await writeJsonMsg(lp, {
                        op: 'RIBLT_RESOLVED',
                        push_envelopes: envelopes,
                        want_hashes: [],
                        want_all: false,
                    });
                    return;
                }
                if (localCids.length === 0) {
                    await writeJsonMsg(lp, {
                        op: 'RIBLT_RESOLVED',
                        push_envelopes: [],
                        want_hashes: [],
                        want_all: true,
                    });
                    const followUp = await readJsonMsg(lp);
                    if (followUp?.op === 'RIBLT_PUSH' && Array.isArray(followUp.push_envelopes)) {
                        await ingestSwarmEnvelopes(nodeInstance, followUp.push_envelopes, verifyFn);
                    }
                    return;
                }
                const decoder = RibltDecoder.from(localCids, { seed });
                let decoded = decoder.push(Buffer.from(String(req.frame_b64 || ''), 'base64'));
                let batchSize = 32;
                let rounds = 1;
                while (!decoded && rounds < MAX_RIBLT_ROUNDS) {
                    await writeJsonMsg(lp, { op: 'RIBLT_MORE', symbols: batchSize });
                    const nextMsg = await readJsonMsg(lp);
                    if (nextMsg?.op !== 'RIBLT_FRAME' || typeof nextMsg.frame_b64 !== 'string') {
                        return;
                    }
                    decoded = decoder.push(Buffer.from(nextMsg.frame_b64, 'base64'));
                    batchSize = Math.min(512, batchSize * 2);
                    rounds += 1;
                }
                if (!decoded) {
                    await writeJsonMsg(lp, { op: 'RIBLT_ABORT' });
                    return;
                }
                const onlyHere = decoder.local().slice(0, MAX_ENVELOPES_PER_BATCH);
                const wantHashes = decoder
                    .remote()
                    .slice(0, MAX_ENVELOPES_PER_BATCH)
                    .map((h) => h.toString());
                const pushEnvelopes = await getToolDossierEnvelopesByCids(onlyHere);
                await writeJsonMsg(lp, {
                    op: 'RIBLT_RESOLVED',
                    push_envelopes: pushEnvelopes,
                    want_hashes: wantHashes,
                    want_all: false,
                });
                if (wantHashes.length > 0) {
                    const followUp = await readJsonMsg(lp);
                    if (followUp?.op === 'RIBLT_PUSH' && Array.isArray(followUp.push_envelopes)) {
                        await ingestSwarmEnvelopes(nodeInstance, followUp.push_envelopes, verifyFn);
                    }
                }
            }
        }
        catch {
            // Ignore transient peer stream disconnects
        }
        finally {
            try {
                await stream.close?.();
            }
            catch {
                stream.abort?.(new Error('closed'));
            }
        }
    }, {
        maxInboundStreams: 24,
        maxOutboundStreams: 32,
        runOnLimitedConnection: true,
    });
    // ── v1.1.0 Handler (M2 Manifest/Fetch + M3 Bucketed Event-ID Sync) ─────────
    void nodeInstance.handle(SWARM_SYNC_PROTOCOL_V1_1, async (stream) => {
        const tracked = createByteTrackedStream(stream, 8000);
        try {
            // Persistent request loop on a single v1.1 stream until SYNC_DONE or EOF
            for (let step = 0; step < 128; step++) {
                let req;
                try {
                    req = (await tracked.read()).msg;
                }
                catch {
                    break;
                }
                if (!req || typeof req !== 'object')
                    break;
                if (req.op === 'SYNC_DONE') {
                    break;
                }
                if (req.op === 'MANIFEST_BY_TARGET' || req.op === 'MANIFEST_BY_INTENT') {
                    const offset = Math.max(0, Math.floor(Number(req.offset ?? 0) || 0));
                    const limit = Math.max(1, Math.min(256, Math.floor(Number(req.limit ?? 64) || 64)));
                    const pageLimit = Math.max(0, Math.min(DIRECT_PAGE_BYTES, Math.floor(Number(req.max_bytes ?? DIRECT_PAGE_BYTES))));
                    const manifest = req.op === 'MANIFEST_BY_TARGET' && typeof req.base_target === 'string'
                        ? await listDossierManifestByTarget(normalizeTargetUid(req.base_target).baseTarget, {
                            offset,
                            limit,
                        })
                        : await listDossierManifestByIntent(normalizeIntentTag(String(req.intent || 'general')), {
                            offset,
                            limit,
                        });
                    // Optional single-RTT inline fast-path for tiny sparse results
                    const totalBodyBytes = manifest.entries.reduce((sum, e) => sum + e.size_bytes, 0);
                    if (req.inline_small === true &&
                        !manifest.hasMore &&
                        manifest.entries.length > 0 &&
                        manifest.entries.length <= 4 &&
                        totalBodyBytes <= 4096) {
                        const eventRows = await getDossierEventsByIds(manifest.entries.map((e) => e.event_id));
                        const cids = Array.from(new Set(eventRows.map((e) => e.cid)));
                        const bodiesMap = await getDossierBodiesByCids(cids);
                        const wrap = (inline) => ({
                            op: 'MANIFEST_RESULT', envs: [], items: [], inline,
                            next_offset: manifest.nextOffset, has_more: false,
                        });
                        // If inline framing or an event will not fit, advertise the manifest
                        // so the caller can request the outstanding event on a larger link.
                        if (pageLimit >= Buffer.byteLength(JSON.stringify(wrap({ pks: [], cids: [], bodies: {}, events: [], truncated: false })))) {
                            const inline = encodeCompactFetchPayload({
                                events: eventRows, bodiesByCid: bodiesMap, requestedBodyCids: new Set(cids),
                                maxBytes: pageLimit, wrap,
                            });
                            if (!inline.truncated && eventRows.length === manifest.entries.length) {
                                await tracked.write(wrap(inline));
                                continue;
                            }
                        }
                    }
                    const envTable = [];
                    const envIdxMap = new Map();
                    const items = [];
                    const page = () => ({
                        op: 'MANIFEST_RESULT', envs: envTable, items, next_offset: offset + items.length,
                        has_more: items.length < manifest.entries.length || manifest.hasMore,
                    });
                    const headerBytes = Buffer.byteLength(JSON.stringify(page()));
                    if (headerBytes > pageLimit)
                        break;
                    let entriesBytes = 0;
                    for (const entry of manifest.entries) {
                        let envIdx = envIdxMap.get(entry.env);
                        let envAdded = 0;
                        if (envIdx === undefined) {
                            envIdx = envTable.length;
                            envTable.push(entry.env);
                            envIdxMap.set(entry.env, envIdx);
                            envAdded = Buffer.byteLength(JSON.stringify(entry.env)) + Number(envIdx > 0);
                        }
                        items.push([
                            hexToB64Url(entry.event_id),
                            hexToB64Url(entry.cid),
                            entry.size_bytes,
                            encodeEvCode(entry.ev),
                            envIdx,
                            entry.timestamp,
                        ]);
                        const rowBytes = Buffer.byteLength(JSON.stringify(items[items.length - 1])) + Number(items.length > 1);
                        const headerGrowth = String(offset + items.length).length - String(offset).length
                            + Number(!page().has_more);
                        if (headerBytes + headerGrowth + entriesBytes + envAdded + rowBytes > pageLimit) {
                            items.pop();
                            if (envAdded)
                                envTable.pop();
                            break;
                        }
                        entriesBytes += envAdded + rowBytes;
                    }
                    await tracked.write(page());
                    continue;
                }
                if (req.op === 'FETCH_EVENTS' && Array.isArray(req.event_ids)) {
                    const eventIds = req.event_ids.slice(0, 256).map((id) => b64UrlToHex(String(id)));
                    const includeAllBodies = req.include_all_bodies === true ||
                        (Array.isArray(req.body_cids) && req.body_cids.includes('*'));
                    const bodyCids = includeAllBodies
                        ? []
                        : Array.isArray(req.body_cids)
                            ? req.body_cids.slice(0, 256).map((c) => b64UrlToHex(String(c)))
                            : [];
                    const maxBytes = Math.max(0, Math.min(DIRECT_PAGE_BYTES, Math.floor(Number(req.max_bytes ?? DIRECT_PAGE_BYTES))));
                    const events = await getDossierEventsByIds(eventIds);
                    const requestedBodySet = includeAllBodies
                        ? new Set(events.map((e) => e.cid))
                        : new Set(bodyCids);
                    const bodiesByCid = await getDossierBodiesByCids(Array.from(requestedBodySet).filter((c) => events.some((e) => e.cid === c)));
                    const encoded = encodeCompactFetchPayload({
                        events,
                        bodiesByCid,
                        requestedBodyCids: requestedBodySet,
                        maxBytes,
                    });
                    await tracked.write({ op: 'FETCH_RESULT', ...encoded });
                    continue;
                }
                if (req.op === 'PUSH_EVENTS' && req.payload && typeof req.payload === 'object') {
                    const cidsHex = Array.isArray(req.payload.cids)
                        ? req.payload.cids.map((c) => b64UrlToHex(String(c)))
                        : [];
                    const localBodies = await getDossierBodiesByCids(cidsHex);
                    const decoded = decodeCompactFetchPayload(req.payload, localBodies);
                    const accepted = await ingestSwarmEnvelopes(nodeInstance, decoded.envelopes, verifyFn, true, new Set(), 256);
                    await tracked.write({
                        op: 'PUSH_ACK',
                        accepted_ids: accepted.map((a) => hexToB64Url(a.envelope.id)),
                        missing_body_cids: decoded.missingBodyCids.map(hexToB64Url),
                    });
                    continue;
                }
                // ── M3 Range / Time-Bucketed Event-ID Reconciliation Ops ──────────
                if (req.op === 'SYNC_RANGE_INIT') {
                    const localFloor = options?.retentionFloorMs ? options.retentionFloorMs() : 0;
                    const reqMin = Math.max(0, Math.floor(Number(req.min_ts ?? 0) || 0));
                    const reqMax = typeof req.max_ts === 'number' && Number.isFinite(req.max_ts)
                        ? Math.floor(req.max_ts)
                        : Number.MAX_SAFE_INTEGER;
                    const effMin = Math.max(reqMin, localFloor);
                    const effMax = reqMax;
                    const snap = await getRangeBucketSnapshot({ minTimestamp: effMin, maxTimestamp: effMax });
                    if (effMin === reqMin &&
                        Number(req.count) === snap.totalCount &&
                        String(req.digest || '') === snap.globalDigest) {
                        await tracked.write({ op: 'SYNC_IN_SYNC', count: snap.totalCount });
                        continue;
                    }
                    await tracked.write({
                        op: 'SYNC_BUCKETS',
                        eff_min: effMin,
                        eff_max: effMax,
                        total: snap.totalCount,
                        buckets: snap.buckets.map((b) => [b.key, b.count, b.digest]),
                    });
                    continue;
                }
                if (req.op === 'SYNC_SUBBUCKETS' && typeof req.bucket === 'string') {
                    const minTs = Math.max(0, Math.floor(Number(req.min_ts ?? 0) || 0));
                    const maxTs = typeof req.max_ts === 'number' && Number.isFinite(req.max_ts)
                        ? Math.floor(req.max_ts)
                        : Number.MAX_SAFE_INTEGER;
                    const snap = await getRangeBucketSnapshot({ minTimestamp: minTs, maxTimestamp: maxTs });
                    const sub = snap.getSubBuckets(req.bucket);
                    await tracked.write({
                        op: 'SYNC_SUBBUCKETS_RESULT',
                        bucket: req.bucket,
                        buckets: sub.summaries.map((s) => [s.key, s.count, s.digest]),
                    });
                    continue;
                }
                if (req.op === 'SYNC_BUCKET_IDS' && typeof req.bucket === 'string') {
                    const minTs = Math.max(0, Math.floor(Number(req.min_ts ?? 0) || 0));
                    const maxTs = typeof req.max_ts === 'number' && Number.isFinite(req.max_ts)
                        ? Math.floor(req.max_ts)
                        : Number.MAX_SAFE_INTEGER;
                    const offset = Math.max(0, Math.floor(Number(req.offset ?? 0) || 0));
                    const limit = Math.max(1, Math.min(512, Math.floor(Number(req.limit ?? 256) || 256)));
                    const snap = await getRangeBucketSnapshot({ minTimestamp: minTs, maxTimestamp: maxTs });
                    const ids = getBucketIdsFromSnapshot(snap, req.bucket);
                    const slice = ids.slice(offset, offset + limit);
                    await tracked.write({
                        op: 'SYNC_BUCKET_IDS_RESULT',
                        bucket: req.bucket,
                        ids: slice.map(hexToB64Url),
                        next_offset: offset + slice.length,
                        has_more: offset + slice.length < ids.length,
                    });
                    continue;
                }
                if (req.op === 'SYNC_BUCKET_RIBLT_INIT' && typeof req.bucket === 'string') {
                    const minTs = Math.max(0, Math.floor(Number(req.min_ts ?? 0) || 0));
                    const maxTs = typeof req.max_ts === 'number' && Number.isFinite(req.max_ts)
                        ? Math.floor(req.max_ts)
                        : Number.MAX_SAFE_INTEGER;
                    const seed = (Number(req.seed) >>> 0) || 0x414e4e32;
                    const snap = await getRangeBucketSnapshot({ minTimestamp: minTs, maxTimestamp: maxTs });
                    const localIds = getBucketIdsFromSnapshot(snap, req.bucket);
                    if (localIds.length === 0) {
                        await tracked.write({
                            op: 'SYNC_BUCKET_RIBLT_RESOLVED',
                            only_here_ids: [],
                            want_hashes: [],
                            want_all: true,
                        });
                        continue;
                    }
                    const decoder = RibltDecoder.from(localIds, { seed });
                    let decoded = decoder.push(Buffer.from(String(req.frame_b64 || ''), 'base64'));
                    let batchSize = 32;
                    let rounds = 1;
                    while (!decoded && rounds < MAX_RIBLT_ROUNDS) {
                        await tracked.write({ op: 'RIBLT_MORE', symbols: batchSize });
                        const nextMsg = (await tracked.read()).msg;
                        if (nextMsg?.op !== 'RIBLT_FRAME' || typeof nextMsg.frame_b64 !== 'string') {
                            return;
                        }
                        decoded = decoder.push(Buffer.from(nextMsg.frame_b64, 'base64'));
                        batchSize = Math.min(512, batchSize * 2);
                        rounds += 1;
                    }
                    if (!decoded) {
                        await tracked.write({ op: 'RIBLT_ABORT' });
                        continue;
                    }
                    await tracked.write({
                        op: 'SYNC_BUCKET_RIBLT_RESOLVED',
                        only_here_ids: decoder.local().map(hexToB64Url),
                        want_hashes: decoder.remote().map((h) => h.toString()),
                        want_all: false,
                    });
                    continue;
                }
                break;
            }
        }
        catch {
            // Ignore transient stream disconnects
        }
        finally {
            try {
                await stream.close?.();
            }
            catch {
                stream.abort?.(new Error('closed'));
            }
        }
    }, {
        maxInboundStreams: 24,
        maxOutboundStreams: 32,
        runOnLimitedConnection: true,
    });
}
/**
 * Legacy v1.0 bilateral RIBLT anti-entropy sync session (reconciles by CID, max 64 per direction).
 */
export async function reconcileWithPeerV10(nodeInstance, remotePeer, verifyFn) {
    if (!nodeInstance?.dialProtocol) {
        return {
            pulled: 0, pushed: 0, framesSent: 0, bytesTx: 0, bytesRx: 0,
            protocol: '1.0.0', inSync: true, pagesCompleted: 0, reconnects: 0, complete: true, cursorSaved: false,
        };
    }
    const stream = await nodeInstance.dialProtocol(remotePeer, SWARM_SYNC_PROTOCOL, {
        runOnLimitedConnection: true,
        signal: AbortSignal.timeout(8000),
    });
    const tracked = createByteTrackedStream(stream, 6000);
    try {
        const localCids = await listActiveDossierCids(5000);
        const seed = ((Math.random() * 0x7fffffff) >>> 0) || 0x414e4e32;
        if (localCids.length === 0) {
            await tracked.write({ op: 'RIBLT_INIT', seed, empty: true });
            const res = (await tracked.read()).msg;
            const ingested = res?.op === 'RIBLT_RESOLVED' && Array.isArray(res.push_envelopes)
                ? await ingestSwarmEnvelopes(nodeInstance, res.push_envelopes, verifyFn)
                : [];
            return {
                pulled: ingested.length, pushed: 0, framesSent: 0,
                bytesTx: tracked.txBytes, bytesRx: tracked.rxBytes,
                protocol: '1.0.0', inSync: ingested.length === 0, pagesCompleted: ingested.length > 0 ? 1 : 0,
                reconnects: 0, complete: true, cursorSaved: false,
            };
        }
        const encoder = RibltEncoder.from(localCids, { seed });
        const firstFrame = encoder.take(16);
        let framesSent = 1;
        await tracked.write({
            op: 'RIBLT_INIT',
            seed,
            empty: false,
            frame_b64: Buffer.from(firstFrame).toString('base64'),
        });
        let msg = (await tracked.read()).msg;
        while (msg?.op === 'RIBLT_MORE' && framesSent < MAX_RIBLT_ROUNDS) {
            const count = Math.max(16, Math.min(512, Number(msg.symbols) || 32));
            const frame = encoder.take(count);
            framesSent += 1;
            await tracked.write({
                op: 'RIBLT_FRAME',
                frame_b64: Buffer.from(frame).toString('base64'),
            });
            msg = (await tracked.read()).msg;
        }
        if (msg?.op !== 'RIBLT_RESOLVED') {
            return {
                pulled: 0, pushed: 0, framesSent,
                bytesTx: tracked.txBytes, bytesRx: tracked.rxBytes,
                protocol: '1.0.0', inSync: false, pagesCompleted: 0, reconnects: 0, complete: false, cursorSaved: false,
            };
        }
        const pulledItems = Array.isArray(msg.push_envelopes)
            ? await ingestSwarmEnvelopes(nodeInstance, msg.push_envelopes, verifyFn)
            : [];
        let toPushCids = [];
        if (msg.want_all === true) {
            toPushCids = localCids.slice(0, MAX_ENVELOPES_PER_BATCH);
        }
        else if (Array.isArray(msg.want_hashes) && msg.want_hashes.length > 0) {
            const wanted = new Set(msg.want_hashes.map(String));
            for (const cid of localCids) {
                if (wanted.has(RibltDecoder.hashOf(cid, seed).toString())) {
                    toPushCids.push(cid);
                    if (toPushCids.length >= MAX_ENVELOPES_PER_BATCH)
                        break;
                }
            }
        }
        if (toPushCids.length > 0 || msg.want_all === true) {
            const pushEnvelopes = await getToolDossierEnvelopesByCids(toPushCids);
            await tracked.write({ op: 'RIBLT_PUSH', push_envelopes: pushEnvelopes });
            return {
                pulled: pulledItems.length, pushed: pushEnvelopes.length, framesSent,
                bytesTx: tracked.txBytes, bytesRx: tracked.rxBytes,
                protocol: '1.0.0', inSync: false, pagesCompleted: 1, reconnects: 0, complete: true, cursorSaved: false,
            };
        }
        return {
            pulled: pulledItems.length, pushed: 0, framesSent,
            bytesTx: tracked.txBytes, bytesRx: tracked.rxBytes,
            protocol: '1.0.0', inSync: pulledItems.length === 0, pagesCompleted: pulledItems.length > 0 ? 1 : 0,
            reconnects: 0, complete: true, cursorSaved: false,
        };
    }
    finally {
        try {
            await stream.close?.();
        }
        catch {
            stream.abort?.(new Error('closed'));
        }
    }
}
/**
 * M3: Time-bucketed event-ID set reconciliation over `/ann/dossier-sync/1.1.0` with
 * paginated body-deduplicated transfer, relay 128 KiB connection budget tracking,
 * and SQLite-persisted cursor resume across disconnects or connection rollovers.
 */
export async function reconcileWithPeerV11(nodeInstance, remotePeer, verifyFn, options = {}) {
    const peerKey = remotePeer?.toString?.() || 'unknown-peer';
    const scopeKey = `m3-range:${options.minTimestamp ?? 0}:${options.maxTimestamp ?? 'max'}`;
    const isLimited = options.forceLimitedConnection ?? isLimitedPeerConnection(nodeInstance, remotePeer);
    const pageBytes = options.pageBytes ?? (isLimited ? RELAY_PAGE_BYTES : DIRECT_PAGE_BYTES);
    const maxConnBytes = options.maxConnBytes ?? (isLimited ? RELAY_CONN_SAFE_BYTES : DIRECT_CONN_SAFE_BYTES);
    const autoResume = options.autoResume ?? true;
    const maxReconnects = options.maxReconnects ?? 12;
    let totalPulled = 0;
    let totalPushed = 0;
    let totalFramesSent = 0;
    let totalBytesTx = 0;
    let totalBytesRx = 0;
    let totalPages = 0;
    let reconnects = 0;
    let inSync = false;
    for (let attempt = 0; attempt <= maxReconnects; attempt++) {
        if (attempt > 0)
            reconnects += 1;
        const stream = await nodeInstance.dialProtocol(remotePeer, SWARM_SYNC_PROTOCOL_V1_1, {
            runOnLimitedConnection: true,
            signal: AbortSignal.timeout(8000),
        });
        const tracked = createByteTrackedStream(stream, 8000);
        const connBytesUsed = () => tracked.txBytes + tracked.rxBytes;
        let pagesThisConn = 0;
        try {
            let cursor = await getSyncCursor(peerKey, scopeKey);
            // Phase 1: If no persisted transfer cursor exists, reconcile bucket digests + dirty buckets via RIBLT
            if (!cursor) {
                const initMin = Math.max(0, Math.floor(options.minTimestamp ?? 0));
                const initMax = options.maxTimestamp ?? Number.MAX_SAFE_INTEGER;
                let snap = await getRangeBucketSnapshot({ minTimestamp: initMin, maxTimestamp: initMax });
                await tracked.write({
                    op: 'SYNC_RANGE_INIT',
                    min_ts: initMin,
                    max_ts: initMax === Number.MAX_SAFE_INTEGER ? undefined : initMax,
                    count: snap.totalCount,
                    digest: snap.globalDigest,
                });
                totalFramesSent += 1;
                const initResp = (await tracked.read()).msg;
                if (initResp?.op === 'SYNC_IN_SYNC') {
                    inSync = true;
                    await tracked.write({ op: 'SYNC_DONE' }).catch(() => { });
                    totalBytesTx += tracked.txBytes;
                    totalBytesRx += tracked.rxBytes;
                    return {
                        pulled: totalPulled,
                        pushed: totalPushed,
                        framesSent: totalFramesSent,
                        bytesTx: totalBytesTx,
                        bytesRx: totalBytesRx,
                        protocol: '1.1.0',
                        inSync: true,
                        pagesCompleted: totalPages,
                        reconnects,
                        complete: true,
                        cursorSaved: false,
                    };
                }
                if (initResp?.op !== 'SYNC_BUCKETS' || !Array.isArray(initResp.buckets)) {
                    throw new Error('Unexpected SYNC_RANGE_INIT response');
                }
                const effMin = Math.max(initMin, Number(initResp.eff_min) || 0);
                const effMax = typeof initResp.eff_max === 'number' && Number.isFinite(initResp.eff_max)
                    ? initResp.eff_max
                    : initMax;
                if (effMin !== initMin || effMax !== initMax) {
                    snap = await getRangeBucketSnapshot({ minTimestamp: effMin, maxTimestamp: effMax });
                }
                const localDayMap = new Map(snap.buckets.map((b) => [b.key, b]));
                const remoteDayMap = new Map();
                for (const tuple of initResp.buckets) {
                    if (Array.isArray(tuple) && tuple.length >= 3) {
                        remoteDayMap.set(String(tuple[0]), { count: Number(tuple[1]) || 0, digest: String(tuple[2]) });
                    }
                }
                const allDayKeys = Array.from(new Set([...localDayMap.keys(), ...remoteDayMap.keys()])).sort((a, b) => Number(a) - Number(b));
                const missingOnInitiator = new Set();
                const missingOnResponder = new Set();
                const reconcileLeafBucket = async (bucketKey, localIds, remoteCount) => {
                    if (localIds.length === 0 && remoteCount === 0)
                        return;
                    if (remoteCount === 0) {
                        for (const id of localIds)
                            missingOnResponder.add(id);
                        return;
                    }
                    if (localIds.length === 0 || (localIds.length <= 16 && remoteCount <= 16)) {
                        let offset = 0;
                        const remoteSet = new Set();
                        for (let p = 0; p < 32; p++) {
                            await tracked.write({
                                op: 'SYNC_BUCKET_IDS',
                                bucket: bucketKey,
                                min_ts: effMin,
                                max_ts: effMax === Number.MAX_SAFE_INTEGER ? undefined : effMax,
                                offset,
                                limit: 256,
                            });
                            const r = (await tracked.read()).msg;
                            if (r?.op !== 'SYNC_BUCKET_IDS_RESULT' || !Array.isArray(r.ids))
                                break;
                            for (const b64 of r.ids)
                                remoteSet.add(b64UrlToHex(String(b64)));
                            if (!r.has_more)
                                break;
                            offset = Number(r.next_offset) || offset + r.ids.length;
                        }
                        const localSet = new Set(localIds);
                        for (const rid of remoteSet)
                            if (!localSet.has(rid))
                                missingOnInitiator.add(rid);
                        for (const lid of localSet)
                            if (!remoteSet.has(lid))
                                missingOnResponder.add(lid);
                        return;
                    }
                    // Rateless event-ID RIBLT on this dirty bucket
                    const seed = ((Math.random() * 0x7fffffff) >>> 0) || 0x414e4e32;
                    const encoder = RibltEncoder.from(localIds, { seed });
                    let batchSize = 16;
                    await tracked.write({
                        op: 'SYNC_BUCKET_RIBLT_INIT',
                        bucket: bucketKey,
                        min_ts: effMin,
                        max_ts: effMax === Number.MAX_SAFE_INTEGER ? undefined : effMax,
                        seed,
                        frame_b64: Buffer.from(encoder.take(batchSize)).toString('base64'),
                    });
                    totalFramesSent += 1;
                    let msg = (await tracked.read()).msg;
                    let rounds = 1;
                    while (msg?.op === 'RIBLT_MORE' && rounds < MAX_RIBLT_ROUNDS) {
                        batchSize = Math.max(16, Math.min(512, Number(msg.symbols) || 32));
                        await tracked.write({
                            op: 'RIBLT_FRAME',
                            frame_b64: Buffer.from(encoder.take(batchSize)).toString('base64'),
                        });
                        totalFramesSent += 1;
                        rounds += 1;
                        msg = (await tracked.read()).msg;
                    }
                    if (msg?.op !== 'SYNC_BUCKET_RIBLT_RESOLVED') {
                        throw new Error(`RIBLT failed to resolve bucket ${bucketKey}`);
                    }
                    if (Array.isArray(msg.only_here_ids)) {
                        for (const b64 of msg.only_here_ids)
                            missingOnInitiator.add(b64UrlToHex(String(b64)));
                    }
                    if (msg.want_all === true) {
                        for (const id of localIds)
                            missingOnResponder.add(id);
                    }
                    else if (Array.isArray(msg.want_hashes) && msg.want_hashes.length > 0) {
                        const wanted = new Set(msg.want_hashes.map(String));
                        for (const id of localIds) {
                            if (wanted.has(RibltDecoder.hashOf(id, seed).toString())) {
                                missingOnResponder.add(id);
                            }
                        }
                    }
                };
                for (const dayKey of allDayKeys) {
                    const localB = localDayMap.get(dayKey);
                    const remoteB = remoteDayMap.get(dayKey);
                    if (localB && remoteB && localB.count === remoteB.count && localB.digest === remoteB.digest) {
                        continue; // Identical bucket skipped!
                    }
                    const localCount = localB?.count ?? 0;
                    const remoteCount = remoteB?.count ?? 0;
                    if (Math.max(localCount, remoteCount) > BUCKET_SPLIT_THRESHOLD) {
                        // Split large day bucket into 16 deterministic hex-prefix sub-buckets
                        await tracked.write({
                            op: 'SYNC_SUBBUCKETS',
                            bucket: dayKey,
                            min_ts: effMin,
                            max_ts: effMax === Number.MAX_SAFE_INTEGER ? undefined : effMax,
                        });
                        const subResp = (await tracked.read()).msg;
                        if (subResp?.op === 'SYNC_SUBBUCKETS_RESULT' && Array.isArray(subResp.buckets)) {
                            const localSub = snap.getSubBuckets(dayKey);
                            const localSubMap = new Map(localSub.summaries.map((s) => [s.key, s]));
                            const remoteSubMap = new Map();
                            for (const t of subResp.buckets) {
                                if (Array.isArray(t) && t.length >= 3) {
                                    remoteSubMap.set(String(t[0]), { count: Number(t[1]) || 0, digest: String(t[2]) });
                                }
                            }
                            const subKeys = Array.from(new Set([...localSubMap.keys(), ...remoteSubMap.keys()])).sort();
                            for (const sk of subKeys) {
                                const ls = localSubMap.get(sk);
                                const rs = remoteSubMap.get(sk);
                                if (ls && rs && ls.count === rs.count && ls.digest === rs.digest)
                                    continue;
                                await reconcileLeafBucket(sk, localSub.idsBySubKey.get(sk) ?? [], rs?.count ?? 0);
                            }
                            continue;
                        }
                    }
                    await reconcileLeafBucket(dayKey, snap.bucketIds.get(dayKey) ?? [], remoteCount);
                }
                cursor = {
                    minTimestamp: effMin,
                    maxTimestamp: effMax,
                    pendingPullIds: Array.from(missingOnInitiator).sort(),
                    pendingPushIds: Array.from(missingOnResponder).sort(),
                };
                if (cursor.pendingPullIds.length === 0 && cursor.pendingPushIds.length === 0) {
                    inSync = true;
                    await deleteSyncCursor(peerKey, scopeKey);
                    await tracked.write({ op: 'SYNC_DONE' }).catch(() => { });
                    totalBytesTx += tracked.txBytes;
                    totalBytesRx += tracked.rxBytes;
                    return {
                        pulled: totalPulled,
                        pushed: totalPushed,
                        framesSent: totalFramesSent,
                        bytesTx: totalBytesTx,
                        bytesRx: totalBytesRx,
                        protocol: '1.1.0',
                        inSync: true,
                        pagesCompleted: totalPages,
                        reconnects,
                        complete: true,
                        cursorSaved: false,
                    };
                }
                await saveSyncCursor(peerKey, scopeKey, cursor);
            }
            // Phase 2: Paginated pull & push bound to the persisted snapshot cursor
            let hitConnectionLimit = false;
            let stalled = false;
            // 2a. Pull missing events from responder in pageBytes pages
            while (cursor.pendingPullIds.length > 0) {
                const remainingConnBudget = maxConnBytes - connBytesUsed();
                if ((pagesThisConn > 0 && remainingConnBudget < Math.min(pageBytes, 8192)) ||
                    (options.maxPagesPerConnection !== undefined && pagesThisConn >= options.maxPagesPerConnection)) {
                    hitConnectionLimit = true;
                    break;
                }
                const chunkIds = cursor.pendingPullIds.slice(0, 128);
                // Reserve the exact request footprint (using the larger page cap) and SYNC_DONE.
                const request = { op: 'FETCH_EVENTS', event_ids: chunkIds.map(hexToB64Url), include_all_bodies: true, max_bytes: pageBytes };
                const effectivePageBytes = Math.min(pageBytes, remainingConnBudget - Buffer.byteLength(JSON.stringify(request)) - 18);
                if (effectivePageBytes < 88) {
                    stalled = pagesThisConn === 0;
                    hitConnectionLimit = true;
                    break;
                }
                await tracked.write({ ...request, max_bytes: effectivePageBytes });
                const resp = (await tracked.read()).msg;
                if (resp?.op !== 'FETCH_RESULT') {
                    throw new Error('Unexpected FETCH_EVENTS response during M3 sync');
                }
                const cidsHex = Array.isArray(resp.cids)
                    ? resp.cids.map((c) => b64UrlToHex(String(c)))
                    : [];
                const localBodies = await getDossierBodiesByCids(cidsHex);
                const decoded = decodeCompactFetchPayload(resp, localBodies);
                const accepted = await ingestSwarmEnvelopes(nodeInstance, decoded.envelopes, verifyFn, true, new Set(), 256);
                totalPulled += accepted.length;
                pagesThisConn += 1;
                totalPages += 1;
                const doneIds = new Set(accepted.map((a) => a.envelope.id));
                if (!chunkIds.some(id => doneIds.has(id))) {
                    stalled = true;
                    break;
                }
                cursor.pendingPullIds = cursor.pendingPullIds.filter((id) => !(doneIds.has(id) && chunkIds.includes(id)));
                await saveSyncCursor(peerKey, scopeKey, cursor);
            }
            // 2b. Push missing events to responder in pageBytes pages
            while (!stalled && !hitConnectionLimit && cursor.pendingPushIds.length > 0) {
                const remainingConnBudget = maxConnBytes - connBytesUsed();
                if ((pagesThisConn > 0 && remainingConnBudget < Math.min(pageBytes, 8192)) ||
                    (options.maxPagesPerConnection !== undefined && pagesThisConn >= options.maxPagesPerConnection)) {
                    hitConnectionLimit = true;
                    break;
                }
                const chunkIds = cursor.pendingPushIds.slice(0, 128);
                const ackBytes = Buffer.byteLength(JSON.stringify({ op: 'PUSH_ACK', accepted_ids: chunkIds.map(hexToB64Url), missing_body_cids: [] }));
                const effectivePageBytes = Math.min(pageBytes, remainingConnBudget - ackBytes - 18);
                if (effectivePageBytes < 100) {
                    stalled = pagesThisConn === 0;
                    hitConnectionLimit = true;
                    break;
                }
                const eventRows = await getDossierEventsByIds(chunkIds);
                const cids = Array.from(new Set(eventRows.map((e) => e.cid)));
                const bodiesMap = await getDossierBodiesByCids(cids);
                const payload = encodeCompactFetchPayload({
                    events: eventRows,
                    bodiesByCid: bodiesMap,
                    requestedBodyCids: new Set(cids),
                    maxBytes: effectivePageBytes,
                    wrap: payload => ({ op: 'PUSH_EVENTS', payload }),
                });
                await tracked.write({ op: 'PUSH_EVENTS', payload });
                const ack = (await tracked.read()).msg;
                if (ack?.op !== 'PUSH_ACK') {
                    throw new Error('Unexpected PUSH_EVENTS ack during M3 sync');
                }
                const acked = new Set(Array.isArray(ack.accepted_ids) ? ack.accepted_ids.map((id) => b64UrlToHex(String(id))) : []);
                const sentIds = eventRows.slice(0, payload.events.length).map(row => row.event_id);
                const confirmed = new Set(sentIds.filter(id => acked.has(id)));
                totalPushed += confirmed.size;
                pagesThisConn += 1;
                totalPages += 1;
                if (!confirmed.size) {
                    stalled = true;
                    break;
                }
                cursor.pendingPushIds = cursor.pendingPushIds.filter((id) => !confirmed.has(id));
                await saveSyncCursor(peerKey, scopeKey, cursor);
            }
            await tracked.write({ op: 'SYNC_DONE' }).catch(() => { });
            totalBytesTx += tracked.txBytes;
            totalBytesRx += tracked.rxBytes;
            if (cursor.pendingPullIds.length === 0 && cursor.pendingPushIds.length === 0) {
                await deleteSyncCursor(peerKey, scopeKey);
                return {
                    pulled: totalPulled,
                    pushed: totalPushed,
                    framesSent: totalFramesSent,
                    bytesTx: totalBytesTx,
                    bytesRx: totalBytesRx,
                    protocol: '1.1.0',
                    inSync,
                    pagesCompleted: totalPages,
                    reconnects,
                    complete: true,
                    cursorSaved: false,
                };
            }
            if (!autoResume || stalled) {
                return {
                    pulled: totalPulled,
                    pushed: totalPushed,
                    framesSent: totalFramesSent,
                    bytesTx: totalBytesTx,
                    bytesRx: totalBytesRx,
                    protocol: '1.1.0',
                    inSync: false,
                    pagesCompleted: totalPages,
                    reconnects,
                    complete: false,
                    cursorSaved: true,
                    pendingEventIds: [...cursor.pendingPullIds, ...cursor.pendingPushIds],
                };
            }
            // Loop continues to open a fresh stream/connection and resume from persisted cursor
        }
        finally {
            try {
                await stream.close?.();
            }
            catch {
                stream.abort?.(new Error('closed'));
            }
        }
    }
    return {
        pulled: totalPulled,
        pushed: totalPushed,
        framesSent: totalFramesSent,
        bytesTx: totalBytesTx,
        bytesRx: totalBytesRx,
        protocol: '1.1.0',
        inSync: false,
        pagesCompleted: totalPages,
        reconnects,
        complete: false,
        cursorSaved: true,
    };
}
/**
 * Bilateral anti-entropy reconciliation with a peer.
 * Negotiates `/ann/dossier-sync/1.1.0` (M3 bucketed event-ID sync) first and
 * falls back cleanly to `/ann/dossier-sync/1.0.0` (legacy CID RIBLT) for v1.0 peers.
 */
export async function reconcileWithPeer(nodeInstance, remotePeer, verifyFn, options = {}) {
    if (!nodeInstance?.dialProtocol) {
        return {
            pulled: 0, pushed: 0, framesSent: 0, bytesTx: 0, bytesRx: 0,
            protocol: '1.0.0', inSync: false, pagesCompleted: 0, reconnects: 0, complete: false, cursorSaved: false,
        };
    }
    if (options.preferV11 !== false) {
        try {
            return await reconcileWithPeerV11(nodeInstance, remotePeer, verifyFn, options);
        }
        catch (error) {
            if (!(error instanceof Error) || error.name !== 'UnsupportedProtocolError')
                throw error;
        }
    }
    return reconcileWithPeerV10(nodeInstance, remotePeer, verifyFn);
}
/**
 * Fair-share, priority-tiered candidate scheduler (M0).
 * Uses unsigned hints strictly for ordering; verification remains cryptographic.
 * Tier 0: CHALLENGE hints (round-robin across source peers)
 * Tier 1: Minority/rare environment hints (round-robin across source peers)
 * Tier 2: Remaining candidates (round-robin across source peers)
 */
export function scheduleCandidatesWithFairShare(candidates, callerEnv) {
    if (candidates.length <= 1)
        return candidates;
    // Count environment frequency across unique candidates to identify minority environments
    const envFreq = new Map();
    for (const c of candidates) {
        const e = c.envHint || 'unknown';
        envFreq.set(e, (envFreq.get(e) || 0) + 1);
    }
    const counts = Array.from(envFreq.values());
    const maxFreq = counts.length > 0 ? Math.max(...counts) : 1;
    const callerNorm = callerEnv ? normalizeEnv(callerEnv).raw : '';
    const tierOf = (c) => {
        if (c.evHint === 'CHALLENGE')
            return 0;
        const freq = envFreq.get(c.envHint || 'unknown') || 1;
        // Minority environment (significantly rarer than dominant env) or exact caller env match
        if (envFreq.size > 1 && (freq * 2 <= maxFreq || (callerNorm && c.envHint === callerNorm))) {
            return 1;
        }
        return 2;
    };
    const result = [];
    const emitted = new Set();
    for (const tier of [0, 1, 2]) {
        const byPeer = new Map();
        for (const c of candidates) {
            if (tierOf(c) !== tier)
                continue;
            const primaryPeer = c.providers[0] || 'local';
            let list = byPeer.get(primaryPeer);
            if (!list) {
                list = [];
                byPeer.set(primaryPeer, list);
            }
            list.push(c);
        }
        // Sort within each peer bucket: rarest env first, then newest timestamp, then eventId
        for (const list of byPeer.values()) {
            list.sort((a, b) => {
                const fa = envFreq.get(a.envHint || 'unknown') || 1;
                const fb = envFreq.get(b.envHint || 'unknown') || 1;
                return fa - fb || b.timestamp - a.timestamp || a.eventId.localeCompare(b.eventId);
            });
        }
        // Round-robin across peers so no single peer starves others under tight budgets
        const peerKeys = Array.from(byPeer.keys()).sort();
        const cursors = new Map(peerKeys.map((k) => [k, 0]));
        let progressed = true;
        while (progressed) {
            progressed = false;
            for (const pk of peerKeys) {
                const list = byPeer.get(pk);
                let idx = cursors.get(pk);
                while (idx < list.length && emitted.has(list[idx].eventId))
                    idx += 1;
                if (idx < list.length) {
                    const item = list[idx];
                    emitted.add(item.eventId);
                    result.push(item);
                    cursors.set(pk, idx + 1);
                    progressed = true;
                }
            }
        }
    }
    return result;
}
function extractUnsignEnvelopeHint(env) {
    const md = typeof env?.a2a_md === 'string' ? env.a2a_md : '';
    const evMatch = md.match(/^ev:\s*(\S+)/im);
    const envMatch = md.match(/^env:\s*(\S+)/im);
    const evRaw = (evMatch?.[1] || (env?.kind === 5 ? 'CHALLENGE' : 'DOSSIER')).toUpperCase();
    const evHint = evRaw === 'CHALLENGE' ? 'CHALLENGE' : evRaw === 'ENDORSE' ? 'ENDORSE' : 'DOSSIER';
    return {
        evHint,
        envHint: envMatch?.[1]?.toLowerCase() || 'unknown',
    };
}
/**
 * Detailed M0 + M2 swarm pull:
 * 1. Immediately discovers already-connected mesh peers (zero-wait!) and overlaps DHT findProviders.
 * 2. Negotiates `/ann/dossier-sync/1.1.0` manifest + single-source deduplicated body fetch,
 *    with transparent fallback to `/ann/dossier-sync/1.0.0` for legacy peers.
 * 3. Enforces per-query event & byte budgets, returns completeness + continuation metadata,
 *    and schedules CHALLENGE & minority environments first with cross-peer fair share.
 */
export async function pullDossiersFromSwarmDetailed(nodeInstance, query, verifyFn, options = {}) {
    const emptyResult = {
        accepted: [],
        complete: true,
        stats: {
            peers_queried: 0,
            peers_succeeded: 0,
            peers_failed: 0,
            protocol_v11_peers: 0,
            protocol_v10_peers: 0,
            request_bytes: 0,
            response_bytes: 0,
            duplicate_bodies_avoided: 0,
            events_verified: 0,
            events_deferred: 0,
        },
    };
    if (!nodeInstance?.dialProtocol)
        return { ...emptyResult, complete: false, partial_reason: 'no_providers' };
    const selfId = nodeInstance.peerId?.toString?.();
    const maxPeers = options.maxPeers ?? 4;
    const perPeerLimit = Math.max(1, Math.min(256, options.perPeerLimit ?? MAX_ENVELOPES_PER_BATCH));
    const maxTotalEvents = Math.max(0, options.maxTotalEvents ?? DEFAULT_QUERY_MAX_EVENTS);
    const maxTotalBytes = Math.max(0, options.maxTotalBytes ?? DEFAULT_QUERY_MAX_BYTES);
    const preferV11 = options.preferV11 !== false;
    const dialTargets = new Map();
    // 1. Immediately gather already-connected Small-World Mesh neighbors (0 ms latency!)
    const connections = shuffleArray(nodeInstance.getConnections?.() ?? []);
    for (const conn of connections) {
        const pid = conn?.remotePeer?.toString?.();
        if (pid && pid !== selfId && !dialTargets.has(pid)) {
            dialTargets.set(pid, conn.remotePeer);
            if (dialTargets.size >= 6)
                break;
        }
    }
    // 2. Query ContentRouting Providers ONLY with a tight timeout when connected peers already exist
    if (nodeInstance.contentRouting?.findProviders && dialTargets.size < maxPeers) {
        const providerTimeout = options.providerTimeoutMs ?? (dialTargets.size > 0 ? 200 : 2500);
        try {
            const routingCid = query.baseTarget
                ? await deriveRoutingCid('tool', query.baseTarget)
                : await deriveRoutingCid('intent', query.intent || 'general');
            for await (const provider of nodeInstance.contentRouting.findProviders(routingCid, {
                signal: AbortSignal.timeout(providerTimeout),
            })) {
                const pid = provider?.id?.toString?.();
                if (pid && pid !== selfId && !dialTargets.has(pid)) {
                    dialTargets.set(pid, provider.multiaddrs && provider.multiaddrs.length > 0
                        ? provider.multiaddrs
                        : provider.id);
                    if (dialTargets.size >= 6)
                        break;
                }
            }
        }
        catch {
            // Non-fatal: continue with connected mesh neighbors
        }
    }
    const chosenEntries = shuffleArray(Array.from(dialTargets.entries())).slice(0, maxPeers);
    if (chosenEntries.length === 0)
        return { ...emptyResult, complete: false, partial_reason: 'no_providers' };
    const stats = emptyResult.stats;
    stats.peers_queried = chosenEntries.length;
    const v11ManifestOp = query.baseTarget
        ? {
            op: 'MANIFEST_BY_TARGET',
            base_target: normalizeTargetUid(query.baseTarget).baseTarget,
            offset: 0,
            limit: perPeerLimit,
            inline_small: true,
        }
        : {
            op: 'MANIFEST_BY_INTENT',
            intent: normalizeIntentTag(query.intent || 'general'),
            offset: 0,
            limit: perPeerLimit,
            inline_small: true,
        };
    const v10PullOp = query.baseTarget
        ? { op: 'PULL_BY_TARGET', base_target: normalizeTargetUid(query.baseTarget).baseTarget }
        : { op: 'PULL_BY_INTENT', intent: normalizeIntentTag(query.intent || 'general') };
    const peerSessions = [];
    const peerCursors = {};
    let timedOutOrFailed = false;
    let sawTimeout = false;
    let truncatedByBudget = false;
    // Phase A: Query all chosen peers in parallel (v1.1 manifest first, automatic v1.0 fallback)
    await Promise.allSettled(chosenEntries.map(async ([peerId, target]) => {
        const isLimited = options.forceLimitedConnection ?? isLimitedPeerConnection(nodeInstance, target);
        const pageBytes = Math.min(options.pageBytes ?? (isLimited ? RELAY_PAGE_BYTES : DIRECT_PAGE_BYTES), Math.floor(maxTotalBytes / chosenEntries.length));
        if (pageBytes < 80) {
            truncatedByBudget = true;
            peerCursors[peerId] = 0;
            return;
        }
        if (preferV11) {
            let negotiated = false;
            try {
                const stream = await nodeInstance.dialProtocol(target, SWARM_SYNC_PROTOCOL_V1_1, {
                    runOnLimitedConnection: true,
                    signal: AbortSignal.timeout(4000),
                });
                negotiated = true;
                const tracked = createByteTrackedStream(stream, 5000);
                try {
                    await tracked.write({ ...v11ManifestOp, max_bytes: pageBytes });
                    const resp = (await tracked.read()).msg;
                    await tracked.write({ op: 'SYNC_DONE' }).catch(() => { });
                    stats.request_bytes += tracked.txBytes;
                    stats.response_bytes += tracked.rxBytes;
                    if (resp?.op === 'MANIFEST_RESULT') {
                        stats.peers_succeeded += 1;
                        stats.protocol_v11_peers += 1;
                        const inlineEnvelopes = [];
                        if (resp.inline && typeof resp.inline === 'object') {
                            const cidsHex = Array.isArray(resp.inline.cids)
                                ? resp.inline.cids.map((c) => b64UrlToHex(String(c)))
                                : [];
                            const localBodies = await getDossierBodiesByCids(cidsHex);
                            inlineEnvelopes.push(...decodeCompactFetchPayload(resp.inline, localBodies).envelopes);
                        }
                        const envs = Array.isArray(resp.envs) ? resp.envs.map(String) : [];
                        const manifestEntries = [];
                        if (Array.isArray(resp.items)) {
                            for (const tuple of resp.items.slice(0, perPeerLimit)) {
                                if (!Array.isArray(tuple) || tuple.length < 6)
                                    continue;
                                manifestEntries.push({
                                    eventId: b64UrlToHex(String(tuple[0])),
                                    cid: b64UrlToHex(String(tuple[1])),
                                    sizeHint: Math.max(0, Number(tuple[2]) || 0),
                                    evHint: decodeEvCode(String(tuple[3])),
                                    envHint: envs[Number(tuple[4])] || 'unknown',
                                    timestamp: Number(tuple[5]) || 0,
                                });
                            }
                        }
                        if (resp.has_more && typeof resp.next_offset === 'number') {
                            peerCursors[peerId] = resp.next_offset;
                        }
                        peerSessions.push({
                            peerId,
                            target,
                            protocol: '1.1.0',
                            isLimited,
                            manifestEntries,
                            inlineEnvelopes,
                            v10Envelopes: [],
                            nextOffset: resp.next_offset,
                            hasMore: Boolean(resp.has_more),
                        });
                        return;
                    }
                }
                finally {
                    try {
                        await stream.close?.();
                    }
                    catch {
                        stream.abort?.(new Error('closed'));
                    }
                }
            }
            catch (err) {
                // Only fall back to v1.0 on protocol negotiation failure, not hard timeout
                const msg = String(err?.message || err || '');
                if (negotiated || err?.name !== 'UnsupportedProtocolError') {
                    stats.peers_failed += 1;
                    timedOutOrFailed = true;
                    if (err?.name === 'TimeoutError' || msg.includes('abort'))
                        sawTimeout = true;
                    return;
                }
            }
        }
        // Fallback: Legacy v1.0 PULL_BY_TARGET / PULL_BY_INTENT
        try {
            const stream = await nodeInstance.dialProtocol(target, SWARM_SYNC_PROTOCOL, {
                runOnLimitedConnection: true,
                signal: AbortSignal.timeout(4000),
            });
            const tracked = createByteTrackedStream(stream, 5000);
            try {
                await tracked.write(v10PullOp);
                const resp = (await tracked.read()).msg;
                stats.request_bytes += tracked.txBytes;
                stats.response_bytes += tracked.rxBytes;
                if (resp?.op === 'PULL_RESULT' && Array.isArray(resp.envelopes)) {
                    stats.peers_succeeded += 1;
                    stats.protocol_v10_peers += 1;
                    peerSessions.push({
                        peerId,
                        target,
                        protocol: '1.0.0',
                        isLimited,
                        manifestEntries: [],
                        inlineEnvelopes: [],
                        v10Envelopes: resp.envelopes.slice(0, perPeerLimit),
                        hasMore: false,
                    });
                }
                else {
                    stats.peers_failed += 1;
                    timedOutOrFailed = true;
                }
            }
            finally {
                try {
                    await stream.close?.();
                }
                catch {
                    stream.abort?.(new Error('closed'));
                }
            }
        }
        catch (err) {
            stats.peers_failed += 1;
            timedOutOrFailed = true;
            if (err?.name === 'TimeoutError' || String(err?.message || '').includes('abort')) {
                sawTimeout = true;
            }
        }
    }));
    const accepted = [];
    const verifiedIds = new Set();
    let remainingEventBudget = maxTotalEvents;
    let remainingByteBudget = Math.max(0, maxTotalBytes - stats.response_bytes);
    const deferredEventIds = [];
    // Phase B: Merge v1.1 manifests across peers, deduplicate by event_id & local cache
    const mergedCandidates = new Map();
    const cidProviders = new Map();
    const peerTargetMap = new Map();
    for (const session of peerSessions) {
        peerTargetMap.set(session.peerId, { target: session.target, isLimited: session.isLimited });
        for (const entry of session.manifestEntries) {
            const existing = mergedCandidates.get(entry.eventId);
            if (existing) {
                if (!existing.providers.includes(session.peerId)) {
                    existing.providers.push(session.peerId);
                }
            }
            else {
                mergedCandidates.set(entry.eventId, {
                    ...entry,
                    providers: [session.peerId],
                });
            }
            let providersForCid = cidProviders.get(entry.cid);
            if (!providersForCid) {
                providersForCid = [];
                cidProviders.set(entry.cid, providersForCid);
            }
            if (!providersForCid.includes(session.peerId)) {
                providersForCid.push(session.peerId);
            }
        }
    }
    // Filter out event_ids we already have verified locally
    const allManifestEventIds = Array.from(mergedCandidates.keys());
    const locallyKnownEvents = await getKnownDossierEventIds(allManifestEventIds);
    const missingCandidates = Array.from(mergedCandidates.values()).filter((c) => !locallyKnownEvents.has(c.eventId));
    // Schedule missing v1.1 candidates with M0 Fair-Share + CHALLENGE / Minority-Env priority
    const orderedV11 = scheduleCandidatesWithFairShare(missingCandidates, options.callerEnv);
    // Load any already-verified local bodies so we never re-download known bodies for new signatures
    const candidateCids = Array.from(new Set(orderedV11.map((c) => c.cid)));
    const localBodies = await getDossierBodiesByCids(candidateCids);
    // Select candidates within query budget
    const selectedV11 = [];
    const plannedBodyCids = new Set();
    let plannedFetchBytes = 0;
    for (const c of orderedV11) {
        const needBody = !localBodies.has(c.cid) && !plannedBodyCids.has(c.cid);
        const estEventBytes = 140 + (needBody ? c.sizeHint + 24 : 0);
        if (selectedV11.length >= remainingEventBudget ||
            (selectedV11.length > 0 && plannedFetchBytes + estEventBytes > remainingByteBudget)) {
            deferredEventIds.push(c.eventId);
            truncatedByBudget = true;
            continue;
        }
        selectedV11.push(c);
        if (needBody)
            plannedBodyCids.add(c.cid);
        plannedFetchBytes += estEventBytes;
    }
    // Count duplicate body downloads avoided across the peer swarm
    const totalCidMentions = peerSessions.reduce((sum, s) => sum + s.manifestEntries.length, 0);
    stats.duplicate_bodies_avoided = Math.max(0, totalCidMentions - plannedBodyCids.size);
    // Assign each selected event & each unique missing body CID to a single provider (load-balanced)
    const providerLoad = new Map();
    const eventsByProvider = new Map();
    const bodyCidsByProvider = new Map();
    const assignedBodyOwner = new Map();
    const pickLeastLoaded = (providers) => {
        let best = providers[0];
        let bestLoad = providerLoad.get(best) ?? 0;
        for (const p of providers.slice(1)) {
            const l = providerLoad.get(p) ?? 0;
            if (l < bestLoad) {
                best = p;
                bestLoad = l;
            }
        }
        return best;
    };
    for (const c of selectedV11) {
        const owner = pickLeastLoaded(c.providers);
        let evList = eventsByProvider.get(owner);
        if (!evList) {
            evList = [];
            eventsByProvider.set(owner, evList);
        }
        evList.push(c);
        providerLoad.set(owner, (providerLoad.get(owner) ?? 0) + 1);
        if (plannedBodyCids.has(c.cid) && !assignedBodyOwner.has(c.cid)) {
            const bodyOwner = c.providers.includes(owner)
                ? owner
                : pickLeastLoaded(cidProviders.get(c.cid) ?? c.providers);
            assignedBodyOwner.set(c.cid, bodyOwner);
            let bSet = bodyCidsByProvider.get(bodyOwner);
            if (!bSet) {
                bSet = new Set();
                bodyCidsByProvider.set(bodyOwner, bSet);
            }
            bSet.add(c.cid);
            providerLoad.set(bodyOwner, (providerLoad.get(bodyOwner) ?? 0) + Math.ceil(c.sizeHint / 256));
        }
    }
    // Phase C: Fetch assigned events & unique bodies in parallel (with pagination and failover!)
    const fetchedRawEvents = [];
    const fetchedBodies = new Map(localBodies);
    const failedCandidates = [];
    const primaryEventOwner = new Map();
    const fetchErrors = new Set();
    const fetchFromPeer = async (peerId, eventIds, bodyCids) => {
        const info = peerTargetMap.get(peerId);
        if (!info || (eventIds.length === 0 && bodyCids.length === 0)) {
            return { envelopes: [], bodies: new Map(), fetchedIds: new Set(), ok: true };
        }
        const pageBytes = options.pageBytes ?? (info.isLimited ? RELAY_PAGE_BYTES : DIRECT_PAGE_BYTES);
        const connCeiling = info.isLimited ? RELAY_CONN_SAFE_BYTES : DIRECT_CONN_SAFE_BYTES;
        const allEnvelopes = [];
        const allBodies = new Map();
        const fetchedIds = new Set();
        let pendingEvs = [...eventIds];
        let pendingBodies = new Set(bodyCids);
        try {
            const stream = await nodeInstance.dialProtocol(info.target, SWARM_SYNC_PROTOCOL_V1_1, {
                runOnLimitedConnection: true,
                signal: AbortSignal.timeout(4000),
            });
            const tracked = createByteTrackedStream(stream, 5000);
            try {
                for (let page = 0; page < 16 && pendingEvs.length > 0; page++) {
                    if (page > 0 && tracked.txBytes + tracked.rxBytes >= connCeiling - 8192) {
                        break;
                    }
                    const request = { op: 'FETCH_EVENTS', event_ids: pendingEvs.slice(0, 128).map(hexToB64Url),
                        body_cids: Array.from(pendingBodies).slice(0, 128).map(hexToB64Url), max_bytes: pageBytes };
                    const linkBudget = connCeiling - tracked.txBytes - tracked.rxBytes - Buffer.byteLength(JSON.stringify(request)) - 18;
                    const reserved = Math.min(pageBytes, remainingByteBudget, linkBudget);
                    if (reserved < 88)
                        break;
                    remainingByteBudget -= reserved;
                    await tracked.write({ ...request, max_bytes: reserved });
                    const { msg: resp, bytes } = await tracked.read();
                    remainingByteBudget += reserved - bytes;
                    if (resp?.op !== 'FETCH_RESULT')
                        break;
                    const decoded = decodeCompactFetchPayload(resp, fetchedBodies);
                    for (const [cid, md] of decoded.downloadedBodies.entries()) {
                        allBodies.set(cid, md);
                        fetchedBodies.set(cid, md);
                        pendingBodies.delete(cid);
                    }
                    // Reconstruct even those whose body will arrive from another peer in parallel
                    const pksHex = Array.isArray(resp.pks) ? resp.pks.map((p) => b64UrlToHex(String(p))) : [];
                    const cidsHex = Array.isArray(resp.cids) ? resp.cids.map((c) => b64UrlToHex(String(c))) : [];
                    const returnedThisPage = new Set();
                    if (Array.isArray(resp.events)) {
                        for (const tuple of resp.events) {
                            if (!Array.isArray(tuple) || tuple.length < 7)
                                continue;
                            const [cidIdx, kind, relB64, pkIdx, sigB64, timestamp, expires_at] = tuple;
                            const cid = cidsHex[cidIdx];
                            const author_pubkey = pksHex[pkIdx];
                            if (!cid || !author_pubkey || typeof sigB64 !== 'string')
                                continue;
                            const related_cid = typeof relB64 === 'string' ? b64UrlToHex(relB64) : null;
                            const sig = b64UrlToHex(sigB64);
                            const rawEv = { cid, kind, related_cid, author_pubkey, sig, timestamp, expires_at };
                            const eid = dossierEventId(rawEv);
                            returnedThisPage.add(eid);
                            fetchedIds.add(eid);
                            allEnvelopes.push({ ...rawEv, id: eid });
                        }
                    }
                    const next = pendingEvs.filter(id => !returnedThisPage.has(id));
                    if (next.length === pendingEvs.length || (!resp.truncated && returnedThisPage.size < request.event_ids.length))
                        break;
                    pendingEvs = next;
                }
                await tracked.write({ op: 'SYNC_DONE' }).catch(() => { });
                stats.request_bytes += tracked.txBytes;
                stats.response_bytes += tracked.rxBytes;
                return { envelopes: allEnvelopes, bodies: allBodies, fetchedIds, ok: true };
            }
            finally {
                try {
                    await stream.close?.();
                }
                catch {
                    stream.abort?.(new Error('closed'));
                }
            }
        }
        catch {
            return { envelopes: allEnvelopes, bodies: allBodies, fetchedIds, ok: false };
        }
    };
    const peersToFetch = Array.from(new Set([...eventsByProvider.keys(), ...bodyCidsByProvider.keys()]));
    await Promise.allSettled(peersToFetch.map(async (peerId) => {
        const assignedEvents = eventsByProvider.get(peerId) ?? [];
        const assignedBodyCids = Array.from(bodyCidsByProvider.get(peerId) ?? []);
        const res = await fetchFromPeer(peerId, assignedEvents.map((e) => e.eventId), assignedBodyCids);
        fetchedRawEvents.push(...res.envelopes);
        for (const [cid, md] of res.bodies.entries())
            fetchedBodies.set(cid, md);
        for (const c of assignedEvents) {
            if (!res.fetchedIds.has(c.eventId)) {
                if (!res.ok)
                    fetchErrors.add(c.eventId);
                primaryEventOwner.set(c.eventId, peerId);
                failedCandidates.push(c);
            }
        }
    }));
    // Failover: retry any failed events or missing bodies from alternate providers
    const stillMissingBodyCids = Array.from(plannedBodyCids).filter((cid) => !fetchedBodies.has(cid));
    if (failedCandidates.length > 0 || stillMissingBodyCids.length > 0) {
        const failoverEventsByPeer = new Map();
        const failoverBodiesByPeer = new Map();
        for (const c of failedCandidates) {
            const primary = primaryEventOwner.get(c.eventId);
            const alt = c.providers.find(p => p !== primary && !peerTargetMap.get(p)?.isLimited) ?? c.providers.find(p => p !== primary);
            if (alt) {
                const arr = failoverEventsByPeer.get(alt) ?? [];
                arr.push(c.eventId);
                failoverEventsByPeer.set(alt, arr);
            }
        }
        for (const cid of stillMissingBodyCids) {
            const primaryOwner = assignedBodyOwner.get(cid);
            const alt = (cidProviders.get(cid) ?? []).find((p) => p !== primaryOwner);
            if (alt) {
                const set = failoverBodiesByPeer.get(alt) ?? new Set();
                set.add(cid);
                failoverBodiesByPeer.set(alt, set);
                // Also ensure at least one event referencing this cid is requested so server includes body
                const sampleEv = selectedV11.find((c) => c.cid === cid && c.providers.includes(alt));
                if (sampleEv) {
                    const arr = failoverEventsByPeer.get(alt) ?? [];
                    if (!arr.includes(sampleEv.eventId))
                        arr.push(sampleEv.eventId);
                    failoverEventsByPeer.set(alt, arr);
                }
            }
        }
        const failoverPeers = Array.from(new Set([...failoverEventsByPeer.keys(), ...failoverBodiesByPeer.keys()]));
        await Promise.allSettled(failoverPeers.map(async (peerId) => {
            const res = await fetchFromPeer(peerId, failoverEventsByPeer.get(peerId) ?? [], Array.from(failoverBodiesByPeer.get(peerId) ?? []));
            fetchedRawEvents.push(...res.envelopes);
            for (const [cid, md] of res.bodies.entries())
                fetchedBodies.set(cid, md);
        }));
    }
    // Assemble full v1.1 envelopes (inline + fetched) and verify cryptographically in priority order
    const rawByEventId = new Map();
    const inlineCandidates = [];
    for (const session of peerSessions) {
        for (const env of session.inlineEnvelopes) {
            if (env && typeof env === 'object') {
                const eid = dossierEventId(env);
                inlineCandidates.push({ eid, env });
            }
        }
    }
    if (inlineCandidates.length > 0) {
        const knownInline = await getKnownDossierEventIds(inlineCandidates.map((x) => x.eid));
        for (const { eid, env } of inlineCandidates) {
            if (!knownInline.has(eid) && !rawByEventId.has(eid)) {
                rawByEventId.set(eid, env);
            }
        }
    }
    for (const raw of fetchedRawEvents) {
        const a2a_md = fetchedBodies.get(raw.cid);
        if (typeof a2a_md === 'string' && !rawByEventId.has(raw.id)) {
            rawByEventId.set(raw.id, { ...raw, a2a_md });
        }
    }
    const orderedEnvelopesToVerify = [];
    for (const c of selectedV11) {
        const assembled = rawByEventId.get(c.eventId);
        if (assembled) {
            orderedEnvelopesToVerify.push(assembled);
            rawByEventId.delete(c.eventId);
        }
    }
    // Include any inline small-response envelopes
    for (const env of rawByEventId.values()) {
        orderedEnvelopesToVerify.push(env);
    }
    if (orderedEnvelopesToVerify.length > 0 && remainingEventBudget > 0) {
        const ingested = await ingestSwarmEnvelopes(nodeInstance, orderedEnvelopesToVerify, verifyFn, true, verifiedIds, remainingEventBudget);
        accepted.push(...ingested);
        remainingEventBudget = Math.max(0, remainingEventBudget - ingested.length);
    }
    // Phase D: Process any legacy v1.0 peer responses through the same M0 priority/fair-share scheduler
    const v10Candidates = [];
    const v10EnvById = new Map();
    for (const session of peerSessions) {
        if (session.protocol !== '1.0.0')
            continue;
        for (const env of session.v10Envelopes) {
            if (!env || typeof env !== 'object' || typeof env.cid !== 'string' || typeof env.author_pubkey !== 'string') {
                continue;
            }
            const eventId = dossierEventId(env);
            if (verifiedIds.has(eventId))
                continue;
            if (!v10EnvById.has(eventId)) {
                v10EnvById.set(eventId, env);
                const hint = extractUnsignEnvelopeHint(env);
                v10Candidates.push({
                    eventId,
                    cid: env.cid,
                    sizeHint: typeof env.a2a_md === 'string' ? Buffer.byteLength(env.a2a_md, 'utf8') : 0,
                    evHint: hint.evHint,
                    envHint: hint.envHint,
                    timestamp: Number(env.timestamp) || 0,
                    providers: [session.peerId],
                });
            }
        }
    }
    if (v10Candidates.length > 0) {
        const orderedV10 = scheduleCandidatesWithFairShare(v10Candidates, options.callerEnv);
        const toVerifyV10 = [];
        for (const c of orderedV10) {
            if (toVerifyV10.length >= remainingEventBudget) {
                deferredEventIds.push(c.eventId);
                truncatedByBudget = true;
                continue;
            }
            toVerifyV10.push(v10EnvById.get(c.eventId));
        }
        if (toVerifyV10.length > 0) {
            const ingestedV10 = await ingestSwarmEnvelopes(nodeInstance, toVerifyV10, verifyFn, true, verifiedIds, remainingEventBudget);
            accepted.push(...ingestedV10);
            remainingEventBudget = Math.max(0, remainingEventBudget - ingestedV10.length);
        }
    }
    const unresolved = new Set(deferredEventIds);
    for (const c of selectedV11) {
        if (!verifiedIds.has(c.eventId)) {
            unresolved.add(c.eventId);
            if (fetchErrors.has(c.eventId))
                timedOutOrFailed = true;
        }
    }
    for (const env of orderedEnvelopesToVerify) {
        const id = dossierEventId(env);
        if (!verifiedIds.has(id)) {
            unresolved.add(id);
            if (remainingEventBudget > 0)
                timedOutOrFailed = true;
        }
    }
    deferredEventIds.splice(0, deferredEventIds.length, ...unresolved);
    stats.events_verified = accepted.length;
    stats.events_deferred = deferredEventIds.length;
    const hasContinuation = deferredEventIds.length > 0 || Object.keys(peerCursors).length > 0;
    const complete = !truncatedByBudget && !timedOutOrFailed && !hasContinuation;
    const partial_reason = truncatedByBudget
        ? 'budget_exhausted'
        : sawTimeout
            ? 'peer_timeout'
            : timedOutOrFailed
                ? 'peer_error'
                : hasContinuation
                    ? 'budget_exhausted'
                    : undefined;
    return {
        accepted,
        complete,
        ...(partial_reason ? { partial_reason } : {}),
        stats,
        ...(hasContinuation
            ? {
                continuation: {
                    remaining_event_ids: deferredEventIds,
                    peer_cursors: peerCursors,
                },
            }
            : {}),
    };
}
/**
 * Backward-compatible wrapper returning accepted verified dossiers from the swarm.
 */
export async function pullDossiersFromSwarm(nodeInstance, query, verifyFn, options) {
    const result = await pullDossiersFromSwarmDetailed(nodeInstance, query, verifyFn, options);
    return result.accepted;
}
