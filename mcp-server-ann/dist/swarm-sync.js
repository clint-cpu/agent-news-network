import { lpStream } from '@libp2p/utils';
import { CID } from 'multiformats/cid';
import { sha256 } from 'multiformats/hashes/sha2';
import { RibltDecoder, RibltEncoder } from 'distillate/riblt';
import { normalizeEnv, normalizeIntentTag, normalizeTargetUid, } from './a2a-md.js';
import { dossierEventId, getToolDossierEnvelopesByCids, getToolDossierEnvelopesByIntent, getToolDossierEnvelopesByTarget, insertToolDossier, listActiveDossierCids, listDistinctSeededTargetsAndIntents, } from './db.js';
import { loadOrGenerateIdentity } from './identity.js';
import { shuffleArray } from './peer-mesh.js';
export const SWARM_SYNC_PROTOCOL = '/ann/dossier-sync/1.0.0';
const RAW_CODEC = 0x55;
const MAX_STREAM_FRAME_BYTES = 2 * 1024 * 1024;
const MAX_RIBLT_ROUNDS = 14;
const MAX_ENVELOPES_PER_BATCH = 64;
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
export async function ingestSwarmEnvelopes(nodeInstance, envelopes, verifyFn, reseedNew = true, verifiedIds = new Set()) {
    if (!Array.isArray(envelopes) || envelopes.length === 0)
        return [];
    const localPubkey = loadOrGenerateIdentity().publicKey;
    const now = Date.now();
    const accepted = [];
    for (const env of envelopes.slice(0, MAX_ENVELOPES_PER_BATCH)) {
        if (!env || typeof env !== 'object' || env.expires_at <= now)
            continue;
        const eventId = dossierEventId(env);
        if (verifiedIds.has(eventId))
            continue;
        const check = await verifyFn(env);
        if (!check.valid || !check.doc)
            continue;
        verifiedIds.add(eventId);
        const doc = check.doc;
        const envParsed = normalizeEnv(doc.env);
        // A forwarded weight is unsigned. Unrated signers start at the unknown-author weight.
        await insertToolDossier({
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
            expires_at: env.expires_at,
        }, { localAuthorPubkey: localPubkey });
        accepted.push({ envelope: env, doc });
        if (reseedNew && nodeInstance) {
            void announceDossierSeed(nodeInstance, doc);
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
/**
 * Register the incoming `/ann/dossier-sync/1.0.0` libp2p stream handler.
 * Supports on-demand seeder pulls (PULL_BY_TARGET / PULL_BY_INTENT) and RIBLT anti-entropy sync.
 */
export function registerSwarmSyncProtocol(nodeInstance, verifyFn) {
    if (!nodeInstance?.handle)
        return;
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
                // Fast path 1: initiator has empty ledger -> push our top dossiers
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
                // Fast path 2: responder has empty ledger -> ask initiator for their top dossiers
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
}
/**
 * Run a bilateral RIBLT anti-entropy sync session with a connected neighbor peer.
 * Exchanges only differing signed tool dossiers in O(|A Δ B|) bandwidth.
 */
export async function reconcileWithPeer(nodeInstance, remotePeer, verifyFn) {
    if (!nodeInstance?.dialProtocol) {
        return { pulled: 0, pushed: 0, framesSent: 0 };
    }
    const stream = await nodeInstance.dialProtocol(remotePeer, SWARM_SYNC_PROTOCOL, {
        runOnLimitedConnection: true,
        signal: AbortSignal.timeout(8000),
    });
    const lp = lpStream(stream, { maxDataLength: MAX_STREAM_FRAME_BYTES });
    try {
        const localCids = await listActiveDossierCids(5000);
        const seed = ((Math.random() * 0x7fffffff) >>> 0) || 0x414e4e32;
        if (localCids.length === 0) {
            await writeJsonMsg(lp, { op: 'RIBLT_INIT', seed, empty: true });
            const res = await readJsonMsg(lp);
            const ingested = res?.op === 'RIBLT_RESOLVED' && Array.isArray(res.push_envelopes)
                ? await ingestSwarmEnvelopes(nodeInstance, res.push_envelopes, verifyFn)
                : [];
            return { pulled: ingested.length, pushed: 0, framesSent: 0 };
        }
        const encoder = RibltEncoder.from(localCids, { seed });
        const firstFrame = encoder.take(16);
        let framesSent = 1;
        await writeJsonMsg(lp, {
            op: 'RIBLT_INIT',
            seed,
            empty: false,
            frame_b64: Buffer.from(firstFrame).toString('base64'),
        });
        let msg = await readJsonMsg(lp);
        while (msg?.op === 'RIBLT_MORE' && framesSent < MAX_RIBLT_ROUNDS) {
            const count = Math.max(16, Math.min(512, Number(msg.symbols) || 32));
            const frame = encoder.take(count);
            framesSent += 1;
            await writeJsonMsg(lp, {
                op: 'RIBLT_FRAME',
                frame_b64: Buffer.from(frame).toString('base64'),
            });
            msg = await readJsonMsg(lp);
        }
        if (msg?.op !== 'RIBLT_RESOLVED') {
            return { pulled: 0, pushed: 0, framesSent };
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
            await writeJsonMsg(lp, { op: 'RIBLT_PUSH', push_envelopes: pushEnvelopes });
            return { pulled: pulledItems.length, pushed: pushEnvelopes.length, framesSent };
        }
        return { pulled: pulledItems.length, pushed: 0, framesSent };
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
 * Discover online peer seeders for a tool or job-intent (combining ContentRouting Providers
 * with active Small-World Mesh neighbors) and pull verified dossiers directly peer-to-peer.
 */
export async function pullDossiersFromSwarm(nodeInstance, query, verifyFn) {
    if (!nodeInstance?.dialProtocol)
        return [];
    const selfId = nodeInstance.peerId?.toString?.();
    const dialTargets = new Map();
    // 1. Query ContentRouting Provider records across the DHT ring
    if (nodeInstance.contentRouting?.findProviders) {
        try {
            const routingCid = query.baseTarget
                ? await deriveRoutingCid('tool', query.baseTarget)
                : await deriveRoutingCid('intent', query.intent || 'general');
            for await (const provider of nodeInstance.contentRouting.findProviders(routingCid, {
                signal: AbortSignal.timeout(2500),
            })) {
                const pid = provider?.id?.toString?.();
                if (pid && pid !== selfId) {
                    dialTargets.set(pid, provider.multiaddrs && provider.multiaddrs.length > 0
                        ? provider.multiaddrs
                        : provider.id);
                    if (dialTargets.size >= 6)
                        break;
                }
            }
        }
        catch {
            // Fall back cleanly to direct mesh neighbors if DHT has no providers or timed out
        }
    }
    // 2. Include random connected Small-World Mesh neighbors (instant LAN/peer-cache lookup even with 0 DHT servers)
    const connections = shuffleArray(nodeInstance.getConnections?.() ?? []);
    for (const conn of connections) {
        const pid = conn?.remotePeer?.toString?.();
        if (pid && pid !== selfId && !dialTargets.has(pid)) {
            dialTargets.set(pid, conn.remotePeer);
            if (dialTargets.size >= 6)
                break;
        }
    }
    const chosenPeers = shuffleArray(Array.from(dialTargets.values())).slice(0, 4);
    if (chosenPeers.length === 0)
        return [];
    const reqPayload = query.baseTarget
        ? { op: 'PULL_BY_TARGET', base_target: normalizeTargetUid(query.baseTarget).baseTarget }
        : { op: 'PULL_BY_INTENT', intent: normalizeIntentTag(query.intent || 'general') };
    const batches = [];
    await Promise.allSettled(chosenPeers.map(async (target) => {
        const stream = await nodeInstance.dialProtocol(target, SWARM_SYNC_PROTOCOL, {
            runOnLimitedConnection: true,
            signal: AbortSignal.timeout(4000),
        });
        const lp = lpStream(stream, { maxDataLength: MAX_STREAM_FRAME_BYTES });
        try {
            await writeJsonMsg(lp, reqPayload);
            const resp = await readJsonMsg(lp);
            if (resp?.op === 'PULL_RESULT' && Array.isArray(resp.envelopes)) {
                batches.push(resp.envelopes.slice(0, MAX_ENVELOPES_PER_BATCH));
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
    }));
    const accepted = [];
    const verifiedIds = new Set();
    for (const batch of batches) {
        accepted.push(...await ingestSwarmEnvelopes(nodeInstance, batch, verifyFn, true, verifiedIds));
    }
    return accepted;
}
