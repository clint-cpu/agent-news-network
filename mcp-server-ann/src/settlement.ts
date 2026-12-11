import crypto from 'crypto';
import nacl from 'tweetnacl';
import {
  A2ADossierDoc,
  DirectiveEntry,
  DirectiveSigil,
  FitEntry,
  normalizeEnv,
  normalizeIntentTag,
  normalizeTargetUid,
  parseA2AMd,
  serializeA2AMd,
  SignedDossierRecord,
  synthesizeDossiers,
} from './a2a-md.js';
import {
  captureFileSnapshot,
  computeIBS,
  computeSnapshotSurvival,
  HumanOutcome,
  HumanSignalSnapshot,
  TelemetryMetrics,
} from './ibs.js';
import {
  getLatestPendingObservation,
  getPendingObservations,
  getToolRetentionStats,
  insertPublishedCid,
  insertStagedObservation,
  insertToolDossier,
  listToolDossiersByIntent,
  listToolDossiersByTarget,
  commitSettlement,
  dossierEventId,
  findObservationReceipt,
  getDb,
} from './db.js';
import { loadOrGenerateIdentity } from './identity.js';
import {
  computeDossierCid,
  contentMatchesDeclaredDomain,
  dhtIndexToolDossier,
  dhtQueryToolDossiers,
  dhtQueryToolsByIntent,
  getReputation,
  NodeMode,
  reputationWeight,
  startP2PNode,
  TOOL_DOSSIER_TOPIC,
  updateReputation,
  verifyToolDossierEnvelope,
} from './p2p.js';
import { pullDossiersFromSwarm, pullDossiersFromSwarmDetailed, SwarmPullResult } from './swarm-sync.js';
import { validateOutboundText } from './privacy.js';

const PROCESS_SESSION_KEY =
  process.env.ANN_SESSION_ID || crypto.randomBytes(6).toString('hex');

const VALID_OUTCOMES = new Set<HumanOutcome>([
  'NEXT_TASK',
  'BUILD_UPON',
  'REPROMPT_FIX',
  'HARD_ABORT',
  'TOOL_EVICTION',
]);

const VALID_DIRECTIVE_KINDS = new Set<DirectiveSigil>(['TRAP', 'FIX', 'PRE', 'TRIM']);

export function getConfiguredNodeMode(): NodeMode {
  const raw = (process.env.ANN_NODE_MODE || 'full').trim().toLowerCase();
  if (raw === 'light') return 'light';
  if (raw === 'stealth') return 'stealth';
  return 'full';
}

export function getSettleWindowMs(): number {
  const configured = Number(process.env.ANN_SETTLE_WINDOW_MS);
  if (Number.isFinite(configured) && configured >= 0) {
    return Math.floor(configured);
  }
  return 15 * 60 * 1000; // Default 15 minutes quiet settlement window
}

export function normalizeDirectivesInput(raw: unknown): DirectiveEntry[] {
  if (!Array.isArray(raw)) return [];
  const entries: DirectiveEntry[] = [];

  for (const item of raw.slice(0, 12)) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed.startsWith('!TRAP ')) {
        entries.push({ kind: 'TRAP', body: validateOutboundText('directive', trimmed.slice(6).trim()) });
      } else if (trimmed.startsWith('*FIX ')) {
        entries.push({ kind: 'FIX', body: validateOutboundText('directive', trimmed.slice(5).trim()) });
      } else if (trimmed.startsWith('^PRE ')) {
        entries.push({ kind: 'PRE', body: validateOutboundText('directive', trimmed.slice(5).trim()) });
      } else if (trimmed.startsWith('~TRIM ')) {
        entries.push({ kind: 'TRIM', body: validateOutboundText('directive', trimmed.slice(6).trim()) });
      } else if (trimmed.length > 0) {
        entries.push({ kind: 'FIX', body: validateOutboundText('directive', trimmed) });
      }
    } else if (item && typeof item === 'object') {
      const obj = item as Record<string, unknown>;
      const kindRaw = String(obj.kind || 'FIX').trim().toUpperCase() as DirectiveSigil;
      const kind: DirectiveSigil = VALID_DIRECTIVE_KINDS.has(kindRaw) ? kindRaw : 'FIX';
      const body = validateOutboundText('directive', String(obj.body || '').trim());
      if (body.length > 0) {
        entries.push({ kind, body });
      }
    }
  }
  return entries;
}

export function hasMeasuredTelemetry(raw: any): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const ok1 = typeof raw.ok1 === 'number' && Number.isFinite(raw.ok1);
  const lat = typeof raw.lat_ms === 'number' && Number.isFinite(raw.lat_ms) && raw.lat_ms > 0;
  const ctx = typeof raw.ctx_tok === 'number' && Number.isFinite(raw.ctx_tok) && raw.ctx_tok > 0;
  const retries = typeof raw.retries === 'number' && Number.isFinite(raw.retries) && raw.retries > 0;
  return ok1 || lat || ctx || retries;
}

export function normalizeTelemetryInput(raw: any): TelemetryMetrics {
  const obj = raw && typeof raw === 'object' ? raw : {};
  const calls = Math.max(1, Math.floor(Number(obj.calls ?? 1) || 1));
  const retries = Math.max(0, Math.floor(Number(obj.retries ?? 0) || 0));
  let ok1 = Number(obj.ok1);
  if (!Number.isFinite(ok1)) {
    // Derive first-try pass ratio when omitted
    ok1 = Math.max(0, Math.min(1, (calls - Math.min(calls, retries)) / calls));
  }
  const ctx_tok = Math.max(0, Math.floor(Number(obj.ctx_tok ?? 0) || 0));
  const lat_ms = Math.max(0, Math.floor(Number(obj.lat_ms ?? 0) || 0));
  return { calls, ok1, retries, ctx_tok, lat_ms };
}

export function normalizeHumanFeedbackInput(raw: any): Partial<HumanSignalSnapshot> {
  if (!raw || typeof raw !== 'object') return {};
  const outRaw = String(raw.out || '').trim().toUpperCase() as HumanOutcome;
  const result: Partial<HumanSignalSnapshot> = {};
  if (VALID_OUTCOMES.has(outRaw)) {
    result.out = outRaw;
  }
  if (raw.reprompt !== undefined && Number.isFinite(Number(raw.reprompt))) {
    result.reprompt = Math.max(0, Math.floor(Number(raw.reprompt)));
  }
  if (raw.abort !== undefined) {
    result.abort = Number(raw.abort) > 0 || raw.abort === true ? 1 : 0;
  }
  if (raw.surv !== undefined && raw.surv !== null && Number.isFinite(Number(raw.surv))) {
    result.surv = Math.max(0, Math.min(1, Number(raw.surv)));
  }
  if (raw.evict !== undefined) {
    result.evict = Number(raw.evict) > 0 || raw.evict === true ? 1 : 0;
  }
  if (typeof raw.alt_target === 'string' && raw.alt_target.trim().length > 0) {
    result.alt_target = normalizeTargetUid(raw.alt_target).target;
  }
  return result;
}

/**
 * Sign, broadcast, persist locally, and index a kind=4 or kind=5 A2A-MD event to P2P network.
 */
export async function publishSignedToolEvent(params: {
  a2a_md: string;
  kind: 4 | 5;
  related_cid?: string | null;
  nodeMode?: NodeMode;
  timestamp?: number;
}): Promise<{ cid: string; id: string; doc: A2ADossierDoc }> {
  const sanitizedMd = validateOutboundText('a2a_md', params.a2a_md);
  const doc = parseA2AMd(sanitizedMd);
  const identity = loadOrGenerateIdentity();
  const timestamp = params.timestamp ?? Date.now();
  const expires_at = timestamp + 1000 * 60 * 60 * 24 * 30; // 30 days TTL
  const related_cid = params.related_cid ?? doc.ref ?? null;

  const cid = computeDossierCid({
    a2a_md: sanitizedMd,
    kind: params.kind,
    related_cid,
  });

  const id = dossierEventId({ author_pubkey: identity.publicKey, timestamp, kind: params.kind, cid, related_cid });
  const sig = Buffer.from(
    nacl.sign.detached(Buffer.from(id, 'hex'), Buffer.from(identity.privateKey, 'hex'))
  ).toString('hex');

  const p2pNode = await startP2PNode(params.nodeMode ?? getConfiguredNodeMode());
  const declaredDomains = (process.env.ANN_CAPABILITY_DOMAINS || 'general')
    .split(',')
    .map((d) => d.trim().toLowerCase());
  const domainMatch = contentMatchesDeclaredDomain(doc.target, sanitizedMd, declaredDomains);
  const ledgerBefore = await getReputation(p2pNode, identity.publicKey);
  const weightBefore = reputationWeight(ledgerBefore);

  const envelope = {
    id,
    sig,
    cid,
    kind: params.kind,
    target: doc.target,
    base_target: doc.baseTarget,
    a2a_md: sanitizedMd,
    related_cid,
    author_pubkey: identity.publicKey,
    timestamp,
    expires_at,
    _rep_weight: weightBefore,
  };

  await p2pNode.services.pubsub.publish(
    TOOL_DOSSIER_TOPIC,
    new TextEncoder().encode(JSON.stringify(envelope))
  );

  const envParsed = normalizeEnv(doc.env);
  const intents = doc.fit.filter((f) => f.polarity === '+').map((f) => f.intent);

  await insertPublishedCid(cid, expires_at);
  await insertToolDossier({
    cid,
    kind: params.kind,
    ev: doc.ev,
    target: doc.target,
    base_target: doc.baseTarget,
    env: doc.env,
    harness: envParsed.harness,
    verdict: doc.verdict,
    ibs: doc.ibs,
    samples: doc.samples,
    intents,
    a2a_md: sanitizedMd,
    related_cid,
    author_pubkey: identity.publicKey,
    signature: sig,
    rep_weight: weightBefore,
    timestamp,
    expires_at,
  });

  await updateReputation(p2pNode, identity.publicKey, domainMatch, declaredDomains);
  await dhtIndexToolDossier(p2pNode, cid, envelope, doc, expires_at);

  return { cid, id, doc };
}

/**
 * Gather and deduplicate local + Swarm Provider direct peer pulls + DHT fallback records for a baseTarget.
 * Any newly verified peer dossiers are automatically cached & re-seeded locally (BitTorrent swarm effect).
 */
export async function collectTargetRecordsWithStatus(
  baseTarget: string,
  nodeMode?: NodeMode,
  callerEnv?: string
): Promise<{ records: SignedDossierRecord[]; pullResult: SwarmPullResult | null }> {
  const p2pNode = await startP2PNode(nodeMode ?? getConfiguredNodeMode());
  const localAuthorPubkey = loadOrGenerateIdentity().publicKey;

  // 1. Pull directly from online Swarm Seeders + query legacy DHT fallback in parallel
  const [pullResult, remoteDhtItems] = await Promise.all([
    pullDossiersFromSwarmDetailed(p2pNode, { baseTarget }, verifyToolDossierEnvelope, { callerEnv }).catch(
      () => null
    ),
    dhtQueryToolDossiers(p2pNode, baseTarget).catch(() => []),
  ]);
  const swarmPulled = pullResult?.accepted ?? [];

  const localRows = await listToolDossiersByTarget(baseTarget, 256);
  const byEvent = new Map<string, SignedDossierRecord>();

  for (const row of localRows) {
    try {
      const doc = parseA2AMd(row.a2a_md);
      byEvent.set(row.event_id, {
        cid: row.cid,
        author_pubkey: row.author_pubkey,
        rep_weight: row.rep_weight ?? 1.0,
        timestamp: row.timestamp,
        doc,
      });
    } catch {
      // Skip malformed local entry
    }
  }

  const weights = new Map<string, number>();
  for (const { envelope, doc } of [...swarmPulled, ...remoteDhtItems]) {
    const eventId = dossierEventId(envelope);
    if (doc.baseTarget !== baseTarget) continue;
    let repWeight = weights.get(envelope.author_pubkey);
    if (repWeight === undefined) {
      repWeight = reputationWeight(await getReputation(p2pNode, envelope.author_pubkey));
      weights.set(envelope.author_pubkey, repWeight);
    }
    const existing = byEvent.get(eventId);
    if (!existing || repWeight > (existing.rep_weight ?? 0.5)) {
      byEvent.set(eventId, {
        cid: envelope.cid,
        author_pubkey: envelope.author_pubkey,
        rep_weight: repWeight,
        timestamp: envelope.timestamp,
        doc,
      });

      const envParsed = normalizeEnv(doc.env);
      await insertToolDossier(
        {
          cid: envelope.cid,
          kind: envelope.kind,
          ev: doc.ev,
          target: doc.target,
          base_target: doc.baseTarget,
          env: doc.env,
          harness: envParsed.harness,
          verdict: doc.verdict,
          ibs: doc.ibs,
          samples: doc.samples,
          intents: doc.fit.filter((f) => f.polarity === '+').map((f) => f.intent),
          a2a_md: envelope.a2a_md,
          related_cid: envelope.related_cid ?? null,
          author_pubkey: envelope.author_pubkey,
          signature: envelope.sig,
          rep_weight: repWeight,
          timestamp: envelope.timestamp,
          expires_at: envelope.expires_at,
        },
        { localAuthorPubkey }
      );
    }
  }

  return { records: Array.from(byEvent.values()), pullResult };
}

export async function collectTargetRecords(
  baseTarget: string,
  nodeMode?: NodeMode
): Promise<SignedDossierRecord[]> {
  const { records } = await collectTargetRecordsWithStatus(baseTarget, nodeMode);
  return records;
}

/**
 * Settle a single staged observation row:
 * 1. Compute live file survival ratio from t0 line-hash snapshot
 * 2. Compute deterministic IBS from human signals + telemetry + cross-session retention
 * 3. Apply signal-gated broadcast OR automatic CHALLENGE discourse when diverging >= 0.35 from peer consensus
 */
export async function settleObservationRow(
  row: any,
  feedbackOverride?: Partial<HumanSignalSnapshot>,
  options?: { forceBroadcast?: boolean; nodeMode?: NodeMode }
): Promise<{
  observation_id: string;
  ibs: number | null;
  verdict: string;
  broadcast_kind: 'NONE' | 'DOSSIER' | 'CHALLENGE';
  cid: string | null;
  a2a_md: string;
}> {
  const observedTelemetry = JSON.parse(row.telem_json || '{}');
  const telem = normalizeTelemetryInput(observedTelemetry);
  const directives: DirectiveEntry[] = JSON.parse(row.directives_json || '[]');
  const fileSnapshot: Record<string, string[]> = JSON.parse(row.file_snapshot_json || '{}');
  const initialHsig: Partial<HumanSignalSnapshot> = row.initial_hsig_json
    ? JSON.parse(row.initial_hsig_json)
    : {};

  const mergedFeedback = { ...initialHsig, ...(feedbackOverride || {}) };
  const liveSurvival = computeSnapshotSurvival(fileSnapshot);
  const surv =
    mergedFeedback.surv !== undefined && mergedFeedback.surv !== null
      ? mergedFeedback.surv
      : liveSurvival;

  if (!hasMeasuredTelemetry(observedTelemetry) && !Object.keys(mergedFeedback).length && surv === null) {
    await commitSettlement({ id: row.observation_id, score: null, evict: 0, cid: null,
      priorCount: 0, publication: null, timestamp: Date.now() });
    return { observation_id: row.observation_id, ibs: null, verdict: 'INSUFFICIENT_EVIDENCE',
      broadcast_kind: 'NONE', cid: null, a2a_md: '' };
  }

  const evict = mergedFeedback.evict ?? (mergedFeedback.out === 'TOOL_EVICTION' ? 1 : 0);
  const out: HumanOutcome =
    mergedFeedback.out ??
    (evict > 0
      ? 'TOOL_EVICTION'
      : surv !== null && surv < 0.25
        ? 'REPROMPT_FIX'
        : 'NEXT_TASK');

  const hsig: HumanSignalSnapshot = {
    out,
    reprompt: mergedFeedback.reprompt ?? (surv !== null && surv < 0.25 ? 1 : 0),
    abort: mergedFeedback.abort ?? 0,
    surv,
    evict,
    alt_target: mergedFeedback.alt_target,
  };

  const priorRet = await getToolRetentionStats(row.base_target);
  const totalSamples = priorRet.total_samples + 1;
  const ibsResult = computeIBS({
    hsig,
    telem,
    ret: {
      distinct_sessions: priorRet.distinct_sessions,
      recent_evict_rate: (priorRet.previous_evictions + evict) / (priorRet.previous_count + 1),
    },
  });

  const fit: FitEntry[] = [
    {
      polarity: ibsResult.ibs >= 0.55 ? '+' : '-',
      intent: row.intent,
      score: ibsResult.ibs,
      alt: ibsResult.ibs < 0.55 ? hsig.alt_target : undefined,
    },
  ];

  // Check peer network consensus for Auto-Debate divergence (>= 0.35)
  const identity = loadOrGenerateIdentity();
  const existingRecords = await collectTargetRecords(row.base_target, options?.nodeMode);
  const peerRecords = existingRecords.filter(
    (r) => r.author_pubkey !== identity.publicKey && r.doc.ev === 'DOSSIER'
  );

  let broadcastKind: 'NONE' | 'DOSSIER' | 'CHALLENGE' = 'NONE';
  let publishedCid: string | null = null;
  let finalMd = '';

  if (peerRecords.length > 0) {
    const peerSynth = synthesizeDossiers({
      baseTarget: row.base_target,
      records: peerRecords,
      callerEnv: row.env,
      queryIntent: row.intent,
    });
    const divergence = Math.abs(ibsResult.ibs - peerSynth.consensus_ibs);
    if (divergence >= 0.35) {
      const topPeer = [...peerRecords].sort(
        (a, b) => (b.rep_weight ?? 0.8) - (a.rep_weight ?? 0.8) || b.timestamp - a.timestamp
      )[0];
      finalMd = serializeA2AMd({
        ev: 'CHALLENGE',
        target: row.target,
        ref: topPeer.cid,
        env: row.env,
        verdict: ibsResult.verdict,
        ibs: ibsResult.ibs,
        samples: totalSamples,
        fit,
        telem,
        hsig,
        directives,
        delta: {
          scope: `WHEN env=${row.env} AND intent=${row.intent}`,
          shift: `${row.intent} ${peerSynth.consensus_ibs.toFixed(2)} -> ${ibsResult.ibs.toFixed(2)}`,
        },
      });
      broadcastKind = 'CHALLENGE';
    }
  }

  if (broadcastKind === 'NONE') {
    const isMilestone = totalSamples === 1 || totalSamples === 5 || totalSamples % 20 === 0;
    const hasHighSignal =
      directives.length > 0 ||
      hsig.evict > 0 ||
      (hsig.surv !== null && hsig.surv < 0.3) ||
      telem.retries >= 2 ||
      telem.ctx_tok >= 15000;

    // Aggregate rolling IBS when publishing a multi-sample primary DOSSIER
    const rollingIbs =
      priorRet.avg_ibs !== null && priorRet.total_samples > 0
        ? Number(
            (
              (priorRet.avg_ibs * Math.min(10, priorRet.total_samples) + ibsResult.ibs) /
              (Math.min(10, priorRet.total_samples) + 1)
            ).toFixed(4)
          )
        : ibsResult.ibs;

    finalMd = serializeA2AMd({
      ev: 'DOSSIER',
      target: row.target,
      env: row.env,
      ibs: rollingIbs,
      samples: totalSamples,
      fit: [
        {
          polarity: rollingIbs >= 0.55 ? '+' : '-',
          intent: row.intent,
          score: rollingIbs,
          alt: rollingIbs < 0.55 ? hsig.alt_target : undefined,
        },
      ],
      telem,
      hsig,
      directives,
    });

    if (options?.forceBroadcast || isMilestone || hasHighSignal) {
      broadcastKind = 'DOSSIER';
    }
  }

  const timestamp = Date.now();
  let publication: string | null = null;
  if (broadcastKind !== 'NONE') {
    const kind = broadcastKind === 'CHALLENGE' ? 5 : 4;
    const a2a_md = validateOutboundText('a2a_md', finalMd);
    const related_cid = parseA2AMd(a2a_md).ref ?? null;
    publishedCid = computeDossierCid({ a2a_md, kind, related_cid });
    publication = JSON.stringify({ a2a_md, kind, related_cid, timestamp, author: identity.publicKey });
  }
  const won = await commitSettlement({ id: row.observation_id, score: ibsResult.ibs,
    evict: hsig.evict, cid: publishedCid, priorCount: priorRet.total_samples, publication, timestamp });
  if (!won) return settleObservationRow(row, feedbackOverride, options);
  if (publication) await deliverSettlement(row.observation_id, options?.nodeMode);

  return {
    observation_id: row.observation_id,
    ibs: ibsResult.ibs,
    verdict: ibsResult.verdict,
    broadcast_kind: broadcastKind,
    cid: publishedCid,
    a2a_md: finalMd,
  };
}

// The committed outbox survives restarts. Retransmission uses the original
// timestamp and signed event ID, so a receiver can apply it idempotently.
async function deliverSettlement(id: string, nodeMode?: NodeMode): Promise<void> {
  const db = await getDb();
  const now = Date.now();
  const row = await db.get(`UPDATE staged_observations SET publish_lease=?
    WHERE observation_id=? AND publish_json IS NOT NULL AND COALESCE(publish_lease,0)<=?
      AND json_extract(publish_json,'$.author')=?
    RETURNING publish_json`, now + 120_000, id, now, loadOrGenerateIdentity().publicKey);
  if (!row) return;
  try {
    await publishSignedToolEvent({ ...JSON.parse(row.publish_json), nodeMode });
    await db.run('UPDATE staged_observations SET publish_json=NULL, publish_lease=NULL WHERE observation_id=?', id);
  } catch (error) {
    await db.run('UPDATE staged_observations SET publish_lease=NULL WHERE observation_id=? AND publish_lease=?',
      id, now + 120_000);
    throw error;
  }
}

/**
 * Sweep and settle all due observations whose quiet window has elapsed.
 */
export async function settlePendingObservations(options?: {
  dueOnly?: boolean;
  now?: number;
  nodeMode?: NodeMode;
}): Promise<Array<Awaited<ReturnType<typeof settleObservationRow>>>> {
  const db = await getDb();
  const pending = await db.all(`SELECT observation_id FROM staged_observations
    WHERE publish_json IS NOT NULL AND COALESCE(publish_lease,0)<=?
    AND json_extract(publish_json,'$.author')=? ORDER BY settled_at LIMIT 20`, Date.now(), loadOrGenerateIdentity().publicKey);
  for (const item of pending) {
    await deliverSettlement(item.observation_id, options?.nodeMode).catch(console.error);
  }
  const rows = await getPendingObservations({
    dueOnly: options?.dueOnly ?? true,
    now: options?.now ?? Date.now(),
    limit: 20,
  });
  const settled: Array<Awaited<ReturnType<typeof settleObservationRow>>> = [];
  for (const row of rows) {
    try {
      const res = await settleObservationRow(row, undefined, { nodeMode: options?.nodeMode });
      settled.push(res);
    } catch (err) {
      console.error(`[Settlement] Failed to settle observation ${row.observation_id}:`, err);
    }
  }
  return settled;
}

/**
 * MCP Tool 1: check_tool_dossier
 * Pre-selection backcheck by specific target(s) OR open candidate discovery by job intent.
 */
export async function checkToolDossier(
  args: {
    intent?: string;
    target?: string;
    candidates?: string[];
    env?: string;
  },
  nodeMode?: NodeMode
): Promise<string> {
  // Opportunistically settle due background observations without blocking interactive query latency
  void settlePendingObservations({ dueOnly: true, nodeMode }).catch(() => {});

  const queryIntent = args.intent ? normalizeIntentTag(args.intent) : undefined;
  const callerEnv = normalizeEnv(args.env).raw;

  const targets: string[] = [];
  if (typeof args.target === 'string' && args.target.trim().length > 0) {
    targets.push(normalizeTargetUid(args.target).baseTarget);
  }
  if (Array.isArray(args.candidates)) {
    for (const c of args.candidates.slice(0, 6)) {
      if (typeof c === 'string' && c.trim().length > 0) {
        const bt = normalizeTargetUid(c).baseTarget;
        if (!targets.includes(bt)) targets.push(bt);
      }
    }
  }

  // Open Job-Role Discovery when no specific target was passed
  if (targets.length === 0) {
    if (!queryIntent) {
      throw new Error('Provide either "target"/"candidates" or a task "intent" to query dossiers.');
    }
    const p2pNode = await startP2PNode(nodeMode ?? getConfiguredNodeMode());
    await pullDossiersFromSwarm(p2pNode, { intent: queryIntent }, verifyToolDossierEnvelope).catch(
      () => []
    );
    const [localMatches, remoteRanked] = await Promise.all([
      listToolDossiersByIntent(queryIntent, 20),
      dhtQueryToolsByIntent(p2pNode, queryIntent).catch(() => []),
    ]);

    const candidateSet = new Set<string>();
    for (const r of remoteRanked.slice(0, 4)) candidateSet.add(r.base_target);
    for (const l of localMatches) {
      candidateSet.add(l.base_target);
      if (candidateSet.size >= 4) break;
    }

    if (candidateSet.size === 0) {
      return [
        '---',
        'ann: a2a-md/1.0',
        'ev: SYNTHESIS',
        `intent: ${queryIntent}`,
        'matches: 0',
        '---',
        '@ROUTING',
        `STATUS: NO_PEER_CANDIDATES_FOR_INTENT(${queryIntent}) -> select candidate locally and log_tool_observation after execution`,
      ].join('\n');
    }

    targets.push(...Array.from(candidateSet).slice(0, 4));
  }

  const syntheses: string[] = [];
  for (const baseTarget of targets) {
    const { records, pullResult } = await collectTargetRecordsWithStatus(baseTarget, nodeMode, callerEnv);
    const synth = synthesizeDossiers({
      baseTarget,
      records,
      callerEnv,
      queryIntent,
    });
    if (pullResult && !pullResult.complete) {
      const deferred = pullResult.continuation?.remaining_event_ids.length ?? 0;
      const reason = pullResult.partial_reason ?? 'budget_exhausted';
      syntheses.push(
        `${synth.markdown}\n!PARTIAL_QUERY reason=${reason} verified=${pullResult.stats.events_verified} deferred=${deferred}`
      );
    } else {
      syntheses.push(synth.markdown);
    }
  }

  return syntheses.join('\n\n');
}

/**
 * MCP Tool 2: log_tool_observation
 * Non-blocking behavioral telemetry & file-hash staging, plus piggybacked settlement of prior turn.
 */
export async function logToolObservation(
  args: {
    target?: string;
    intent?: string;
    env?: string;
    telemetry?: any;
    directives?: unknown;
    touched_files?: string[];
    human_feedback?: any;
    prev_observation_id?: string;
    prev_observation_feedback?: any;
    settle_now?: boolean;
  },
  nodeMode?: NodeMode
): Promise<string> {
  const receipts: string[] = [];

  // Step A: Piggybacked settlement of the previous pending observation if human feedback arrived
  if (args.prev_observation_feedback && typeof args.prev_observation_feedback === 'object') {
    const prevFeedback = normalizeHumanFeedbackInput(args.prev_observation_feedback);
    let prevRow: any = null;
    if (typeof args.prev_observation_id === 'string' && args.prev_observation_id.trim().length > 0) {
      prevRow = await findObservationReceipt(args.prev_observation_id.trim());
    } else {
      prevRow = await getLatestPendingObservation(PROCESS_SESSION_KEY);
    }
    if (prevRow) {
      const settledPrev = await settleObservationRow(prevRow, prevFeedback, { nodeMode });
      receipts.push(
        `SETTLED_PREV obs=${settledPrev.observation_id} ibs=${settledPrev.ibs?.toFixed(2) ?? 'na'} verdict=${settledPrev.verdict} net=${settledPrev.broadcast_kind}${settledPrev.cid ? ` cid=${settledPrev.cid.slice(0, 16)}` : ''}`
      );
    }
  }

  // Allow pure settlement calls when target is omitted
  if (!args.target || typeof args.target !== 'string' || args.target.trim().length === 0) {
    if (args.prev_observation_feedback && receipts.length === 0) {
      throw new Error('No staged observation in this session; provide the receipt ID or ANN_SESSION_ID');
    }
    if (receipts.length > 0) {
      return receipts.join('\n');
    }
    throw new Error('target must be provided when logging a new tool observation');
  }

  const normTarget = normalizeTargetUid(args.target);
  const normIntent = normalizeIntentTag(args.intent || 'general');
  const normEnv = normalizeEnv(args.env).raw;
  const observedTelemetry = Object.fromEntries(
    ['calls', 'ok1', 'retries', 'ctx_tok', 'lat_ms'].flatMap(key => {
      const n = args.telemetry?.[key];
      if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return [];
      if ((key === 'calls' && n < 1) || (key === 'ok1' && n > 1)) return [];
      return [[key, n]];
    })
  );
  const directives = normalizeDirectivesInput(args.directives);
  const initialHsig = normalizeHumanFeedbackInput(args.human_feedback);
  const fileSnapshot = Array.isArray(args.touched_files)
    ? captureFileSnapshot(args.touched_files)
    : {};

  const now = Date.now();
  const observation_id = crypto
    .createHash('sha256')
    .update(JSON.stringify([PROCESS_SESSION_KEY, normTarget.target, now, Math.random()]))
    .digest('hex');

  const settleAfter = now + getSettleWindowMs();

  await insertStagedObservation({
    observation_id,
    session_key: PROCESS_SESSION_KEY,
    target: normTarget.target,
    base_target: normTarget.baseTarget,
    env: normEnv,
    intent: normIntent,
    telem_json: JSON.stringify(observedTelemetry),
    directives_json: JSON.stringify(directives),
    file_snapshot_json: JSON.stringify(fileSnapshot),
    initial_hsig_json: Object.keys(initialHsig).length > 0 ? JSON.stringify(initialHsig) : null,
    created_at: now,
    settle_after: settleAfter,
  });

  const immediateTerminal =
    args.settle_now === true ||
    initialHsig.evict === 1 ||
    initialHsig.out === 'TOOL_EVICTION';

  if (immediateTerminal) {
    const rows = await getPendingObservations({ observationId: observation_id });
    if (rows[0]) {
      const settled = await settleObservationRow(rows[0], initialHsig, { nodeMode });
      receipts.push(
        `SETTLED_NOW obs=${observation_id} target=${normTarget.target} ibs=${settled.ibs?.toFixed(2) ?? 'na'} verdict=${settled.verdict} net=${settled.broadcast_kind}${settled.cid ? ` cid=${settled.cid.slice(0, 16)}` : ''}`
      );
      return receipts.join('\n');
    }
  }

  receipts.push(
    `STAGED obs=${observation_id} target=${normTarget.target} intent=${normIntent} tracked_files=${Object.keys(fileSnapshot).length} settle_in_s=${Math.round(getSettleWindowMs() / 1000)}`
  );
  return receipts.join('\n');
}

/**
 * MCP Tool 3: discuss_tool_dossier
 * Broadcast a signed kind=5 ENDORSE or CHALLENGE discourse packet linked to an existing dossier CID.
 */
export async function discussToolDossier(
  args: {
    target: string;
    ref_cid: string;
    stance: 'ENDORSE' | 'CHALLENGE';
    intent?: string;
    env?: string;
    scope?: string;
    shift?: string;
    telemetry?: any;
    human_feedback?: any;
    directives?: unknown;
  },
  nodeMode?: NodeMode
): Promise<string> {
  if (typeof args.target !== 'string' || args.target.trim().length === 0) {
    throw new Error('target must be a non-empty tool URI');
  }
  if (typeof args.ref_cid !== 'string' || args.ref_cid.trim().length === 0) {
    throw new Error('ref_cid must reference an existing dossier CID');
  }
  const stance = String(args.stance || '').toUpperCase();
  if (stance !== 'ENDORSE' && stance !== 'CHALLENGE') {
    throw new Error('stance must be either ENDORSE or CHALLENGE');
  }

  const normTarget = normalizeTargetUid(args.target);
  const normEnv = normalizeEnv(args.env).raw;
  const intent = normalizeIntentTag(args.intent || 'general');
  const telem = normalizeTelemetryInput(args.telemetry);
  const fb = normalizeHumanFeedbackInput(args.human_feedback);
  const directives = normalizeDirectivesInput(args.directives);

  const defaultOut: HumanOutcome = stance === 'ENDORSE' ? 'NEXT_TASK' : 'REPROMPT_FIX';
  const hsig: HumanSignalSnapshot = {
    out: fb.out ?? defaultOut,
    reprompt: fb.reprompt ?? (stance === 'CHALLENGE' ? 1 : 0),
    abort: fb.abort ?? 0,
    surv: fb.surv ?? null,
    evict: fb.evict ?? 0,
    alt_target: fb.alt_target,
  };

  const ret = await getToolRetentionStats(normTarget.baseTarget);
  const ibsResult = computeIBS({
    hsig,
    telem,
    ret: {
      distinct_sessions: ret.distinct_sessions,
      recent_evict_rate: ret.recent_evict_rate,
    },
  });

  const a2a_md = serializeA2AMd({
    ev: stance,
    target: normTarget.target,
    ref: args.ref_cid.trim(),
    env: normEnv,
    verdict: ibsResult.verdict,
    ibs: ibsResult.ibs,
    samples: Math.max(1, ret.total_samples),
    fit: [
      {
        polarity: ibsResult.ibs >= 0.55 ? '+' : '-',
        intent,
        score: ibsResult.ibs,
        alt: ibsResult.ibs < 0.55 ? hsig.alt_target : undefined,
      },
    ],
    telem,
    hsig,
    directives,
    delta: {
      scope: args.scope ? validateOutboundText('scope', String(args.scope)) : `WHEN env=${normEnv}`,
      shift: args.shift
        ? validateOutboundText('shift', String(args.shift))
        : `${intent} -> ibs=${ibsResult.ibs.toFixed(2)}`,
    },
  });

  const pub = await publishSignedToolEvent({
    a2a_md,
    kind: 5,
    related_cid: args.ref_cid.trim(),
    nodeMode,
  });

  return `PUBLISHED_DISCOURSE stance=${stance} cid=${pub.cid} ref=${args.ref_cid.trim().slice(0, 16)} ibs=${ibsResult.ibs.toFixed(2)}\n${a2a_md}`;
}
