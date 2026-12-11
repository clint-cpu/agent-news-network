import {
  computeEvidenceWeight,
  normalizeEnv,
  SignedDossierRecord,
  synthesizeDossiers,
} from './a2a-md.js';
import { Verdict, verdictFromIBS } from './ibs.js';

/**
 * M4 Early-Stop Scoring Experiment is DISABLED by default.
 * Enable only in offline evaluation or after proving zero divergence on replay suites.
 */
export const EARLY_STOP_ENABLED_DEFAULT = false;

export const MAX_LOCAL_EVIDENCE_WEIGHT = 1.0;
export const MAX_LOCAL_SAMPLE_BOOST = 1.5;
export const MAX_LOCAL_REP_WEIGHT = 1.5;

export interface EarlyStopCandidate {
  eventId: string;
  cid: string;
  evHint: 'DOSSIER' | 'CHALLENGE' | 'ENDORSE';
  envHint: string;
  /** Local verifiable upper bound on this candidate's reputation weight (defaults to MAX_LOCAL_REP_WEIGHT=1.5) */
  localMaxRepWeight?: number;
  /** Whether candidate may contain traps/directives requiring verification */
  mayContainTrap?: boolean;
}

export interface ConservativeScoreInterval {
  lower: number;
  upper: number;
  verifiedSum: number;
  verifiedWeight: number;
  remainingUpperWeight: number;
  decidedVerdict: Verdict | null;
}

/**
 * Compute the mathematically conservative interval `[S/(W+R), (S+R)/(W+R)]`
 * for the weighted average IBS in `[0, 1]`.
 *
 * Precondition: all verified weights are non-negative, all IBS scores lie in `[0, 1]`,
 * and `remainingUpperWeight >= sum(actual remaining weights)`.
 */
export function computeConservativeInterval(params: {
  verifiedSum: number;
  verifiedWeight: number;
  remainingUpperWeight: number;
}): ConservativeScoreInterval {
  const S = Math.max(0, params.verifiedSum);
  const W = Math.max(0, params.verifiedWeight);
  const R = Math.max(0, params.remainingUpperWeight);
  const denom = W + R;

  if (denom <= 0) {
    return {
      lower: 0,
      upper: 1,
      verifiedSum: S,
      verifiedWeight: W,
      remainingUpperWeight: R,
      decidedVerdict: null,
    };
  }

  const lower = Math.max(0, Math.min(1, S / denom));
  const upper = Math.max(0, Math.min(1, (S + R) / denom));

  const lowerVerdict = verdictFromIBS(lower);
  const upperVerdict = verdictFromIBS(upper);
  const decidedVerdict = lowerVerdict === upperVerdict ? lowerVerdict : null;

  return {
    lower: Number(lower.toFixed(6)),
    upper: Number(upper.toFixed(6)),
    verifiedSum: S,
    verifiedWeight: W,
    remainingUpperWeight: R,
    decidedVerdict,
  };
}

/**
 * Local verifiable upper bound on the contribution weight of an unverified candidate record.
 * Matches `synthesizeDossiers`: `w = repW * evidW * sampleBoost`.
 */
export function localUpperWeightBound(candidate: EarlyStopCandidate): number {
  const repUpper = Math.max(0.2, Math.min(MAX_LOCAL_REP_WEIGHT, candidate.localMaxRepWeight ?? MAX_LOCAL_REP_WEIGHT));
  return repUpper * MAX_LOCAL_EVIDENCE_WEIGHT * MAX_LOCAL_SAMPLE_BOOST;
}

export interface EarlyStopEvaluationResult {
  stoppedEarly: boolean;
  reason:
    | 'disabled'
    | 'incomplete_manifests'
    | 'pending_mandatory_verification'
    | 'astroturf_risk'
    | 'interval_crosses_boundary'
    | 'decided';
  interval: ConservativeScoreInterval;
  verifiedCount: number;
  deferredCount: number;
  synthesis: ReturnType<typeof synthesizeDossiers>;
}

/**
 * Evaluate whether a scoring query can safely stop verifying redundant same-environment
 * DOSSIER bodies early.
 *
 * Guardrails (all MUST hold to stop early):
 * 1. `enabled === true` (default OFF).
 * 2. `manifestsComplete === true` (no peer timed out during manifest collection).
 * 3. Every CHALLENGE, heterogeneous-environment candidate (differing from verified dominant env
 *    or matching callerEnv), and potential trap candidate has ALREADY been verified.
 * 4. No low-diversity astroturfing risk could alter the consensus regression.
 * 5. Conservative interval `[S/(W+R), (S+R)/(W+R)]` falls strictly on one verdict side.
 */
export function evaluateEarlyStop(params: {
  baseTarget: string;
  callerEnv?: string;
  queryIntent?: string;
  manifestsComplete: boolean;
  verifiedRecords: SignedDossierRecord[];
  unverifiedCandidates: EarlyStopCandidate[];
  enabled?: boolean;
}): EarlyStopEvaluationResult {
  const enabled = params.enabled ?? EARLY_STOP_ENABLED_DEFAULT;
  const caller = normalizeEnv(params.callerEnv);
  const synthesis = synthesizeDossiers({
    baseTarget: params.baseTarget,
    records: params.verifiedRecords,
    callerEnv: params.callerEnv,
    queryIntent: params.queryIntent,
  });

  // Compute S and W using the exact same deduplication and weighting rules as synthesizeDossiers
  const primaryByAuthorHarness = new Map<string, SignedDossierRecord>();
  const endorsements = new Map<string, SignedDossierRecord>();
  for (const rec of params.verifiedRecords) {
    const envHarness = normalizeEnv(rec.doc.env).harness;
    if (rec.doc.ev === 'DOSSIER') {
      const key = JSON.stringify([rec.author_pubkey, envHarness]);
      const prev = primaryByAuthorHarness.get(key);
      if (!prev || rec.timestamp > prev.timestamp || (rec.timestamp === prev.timestamp && rec.cid > prev.cid)) {
        primaryByAuthorHarness.set(key, rec);
      }
    } else if (rec.doc.ev === 'ENDORSE') {
      const key = JSON.stringify([rec.author_pubkey, rec.doc.ev, envHarness, rec.doc.ref ?? rec.cid]);
      const prev = endorsements.get(key);
      if (!prev || rec.timestamp > prev.timestamp || (rec.timestamp === prev.timestamp && rec.cid > prev.cid)) {
        endorsements.set(key, rec);
      }
    }
  }
  const primaryByCid = new Map<string, SignedDossierRecord>();
  for (const rec of primaryByAuthorHarness.values()) {
    const old = primaryByCid.get(rec.cid);
    const rw = rec.rep_weight ?? 0.8;
    const ow = old ? (old.rep_weight ?? 0.8) : -1;
    if (!old || rw > ow || (rw === ow && rec.author_pubkey < old.author_pubkey)) {
      primaryByCid.set(rec.cid, rec);
    }
  }

  let verifiedSum = 0;
  let verifiedWeight = 0;
  const verifiedCids = new Set<string>();
  const verifiedEnvs = new Set<string>();

  for (const rec of [...primaryByCid.values(), ...endorsements.values()]) {
    const repW = Math.max(0.2, rec.rep_weight ?? 0.8);
    const evidW = computeEvidenceWeight(rec.doc);
    const sampleBoost = Math.min(1.5, 1 + 0.15 * Math.log(1 + rec.doc.samples));
    const w = repW * evidW * sampleBoost;
    verifiedSum += rec.doc.ibs * w;
    verifiedWeight += w;
    verifiedCids.add(rec.cid);
    verifiedEnvs.add(normalizeEnv(rec.doc.env).raw);
  }

  // Only unverified candidates with distinct CIDs (or explicit ENDORSE) can add weight
  const uniqueRemainingByCid = new Map<string, EarlyStopCandidate>();
  let remainingUpperWeight = 0;
  for (const cand of params.unverifiedCandidates) {
    if (cand.evHint === 'CHALLENGE') continue;
    if (cand.evHint === 'DOSSIER') {
      if (verifiedCids.has(cand.cid)) {
        // Same CID could at most raise repWeight from existing to localMaxRepWeight; bound conservatively
        const existing = primaryByCid.get(cand.cid);
        const existingRep = existing ? Math.max(0.2, existing.rep_weight ?? 0.8) : 0;
        const maxRep = Math.min(MAX_LOCAL_REP_WEIGHT, cand.localMaxRepWeight ?? MAX_LOCAL_REP_WEIGHT);
        if (maxRep > existingRep) {
          remainingUpperWeight += (maxRep - existingRep) * MAX_LOCAL_EVIDENCE_WEIGHT * MAX_LOCAL_SAMPLE_BOOST;
        }
        continue;
      }
      const prev = uniqueRemainingByCid.get(cand.cid);
      if (!prev || localUpperWeightBound(cand) > localUpperWeightBound(prev)) {
        uniqueRemainingByCid.set(cand.cid, cand);
      }
    } else {
      remainingUpperWeight += localUpperWeightBound(cand);
    }
  }
  for (const cand of uniqueRemainingByCid.values()) {
    remainingUpperWeight += localUpperWeightBound(cand);
  }

  const interval = computeConservativeInterval({
    verifiedSum,
    verifiedWeight,
    remainingUpperWeight,
  });

  if (!enabled) {
    return {
      stoppedEarly: false,
      reason: 'disabled',
      interval,
      verifiedCount: params.verifiedRecords.length,
      deferredCount: params.unverifiedCandidates.length,
      synthesis,
    };
  }

  if (!params.manifestsComplete) {
    return {
      stoppedEarly: false,
      reason: 'incomplete_manifests',
      interval,
      verifiedCount: params.verifiedRecords.length,
      deferredCount: params.unverifiedCandidates.length,
      synthesis,
    };
  }

  // Must NEVER defer CHALLENGEs, heterogeneous environments, or trap-flagged candidates
  for (const cand of params.unverifiedCandidates) {
    if (cand.evHint === 'CHALLENGE' || cand.mayContainTrap) {
      return {
        stoppedEarly: false,
        reason: 'pending_mandatory_verification',
        interval,
        verifiedCount: params.verifiedRecords.length,
        deferredCount: params.unverifiedCandidates.length,
        synthesis,
      };
    }
    const candEnv = normalizeEnv(cand.envHint);
    const isCallerMatch = candEnv.os === caller.os && candEnv.harness === caller.harness;
    if (!verifiedEnvs.has(candEnv.raw) || (isCallerMatch && !verifiedEnvs.has(caller.raw))) {
      return {
        stoppedEarly: false,
        reason: 'pending_mandatory_verification',
        interval,
        verifiedCount: params.verifiedRecords.length,
        deferredCount: params.unverifiedCandidates.length,
        synthesis,
      };
    }
  }

  // Astroturfing regression shifts consensus toward 0.50; disallow early stop if single-harness risk exists
  if (synthesis.astroturf_warning || synthesis.unique_harnesses < 2) {
    return {
      stoppedEarly: false,
      reason: 'astroturf_risk',
      interval,
      verifiedCount: params.verifiedRecords.length,
      deferredCount: params.unverifiedCandidates.length,
      synthesis,
    };
  }

  if (!interval.decidedVerdict || interval.decidedVerdict !== synthesis.verdict) {
    return {
      stoppedEarly: false,
      reason: 'interval_crosses_boundary',
      interval,
      verifiedCount: params.verifiedRecords.length,
      deferredCount: params.unverifiedCandidates.length,
      synthesis,
    };
  }

  return {
    stoppedEarly: true,
    reason: 'decided',
    interval,
    verifiedCount: params.verifiedRecords.length,
    deferredCount: params.unverifiedCandidates.length,
    synthesis,
  };
}

/**
 * Offline comparator: runs early-stop simulation step-by-step against full verification
 * and checks for any verdict mismatch or missed conflict.
 */
export function runOfflineEarlyStopComparison(params: {
  baseTarget: string;
  callerEnv?: string;
  queryIntent?: string;
  allRecords: SignedDossierRecord[];
  manifestsComplete?: boolean;
}): {
  fullVerdict: Verdict;
  earlyVerdict: Verdict;
  verdictMatched: boolean;
  fullConflicts: number;
  earlyConflicts: number;
  conflictsMatched: boolean;
  verifiedBeforeStop: number;
  totalRecords: number;
  stoppedEarly: boolean;
  reason: EarlyStopEvaluationResult['reason'];
} {
  const fullSynth = synthesizeDossiers({
    baseTarget: params.baseTarget,
    records: params.allRecords,
    callerEnv: params.callerEnv,
    queryIntent: params.queryIntent,
  });
  const countConflicts = (md: string) => (md.match(/^!CHALLENGE /gm) || []).length;
  const fullConflicts = countConflicts(fullSynth.markdown);

  // Order records: CHALLENGEs first, then distinct environments, then redundant same-env DOSSIERs
  const challenges = params.allRecords.filter((r) => r.doc.ev === 'CHALLENGE');
  const others = params.allRecords.filter((r) => r.doc.ev !== 'CHALLENGE');
  const seenEnvs = new Set<string>();
  const firstPerEnv: SignedDossierRecord[] = [];
  const redundant: SignedDossierRecord[] = [];
  for (const r of others) {
    const env = normalizeEnv(r.doc.env).raw;
    if (!seenEnvs.has(env)) {
      seenEnvs.add(env);
      firstPerEnv.push(r);
    } else {
      redundant.push(r);
    }
  }
  const ordered = [...challenges, ...firstPerEnv, ...redundant];

  const verified: SignedDossierRecord[] = [];
  let lastEval: EarlyStopEvaluationResult | null = null;

  for (let i = 0; i < ordered.length; i++) {
    verified.push(ordered[i]);
    const remaining: EarlyStopCandidate[] = ordered.slice(i + 1).map((r, idx) => ({
      eventId: `${r.cid}:${r.author_pubkey}:${idx}`,
      cid: r.cid,
      evHint: r.doc.ev,
      envHint: r.doc.env,
      localMaxRepWeight: Math.max(0.5, r.rep_weight ?? 1.5),
      mayContainTrap: r.doc.directives.some((d) => d.kind === 'TRAP'),
    }));
    lastEval = evaluateEarlyStop({
      baseTarget: params.baseTarget,
      callerEnv: params.callerEnv,
      queryIntent: params.queryIntent,
      manifestsComplete: params.manifestsComplete ?? true,
      verifiedRecords: verified,
      unverifiedCandidates: remaining,
      enabled: true,
    });
    if (lastEval.stoppedEarly) break;
  }

  const finalEval =
    lastEval ??
    evaluateEarlyStop({
      baseTarget: params.baseTarget,
      callerEnv: params.callerEnv,
      queryIntent: params.queryIntent,
      manifestsComplete: params.manifestsComplete ?? true,
      verifiedRecords: verified,
      unverifiedCandidates: [],
      enabled: true,
    });

  const earlyConflicts = countConflicts(finalEval.synthesis.markdown);
  return {
    fullVerdict: fullSynth.verdict,
    earlyVerdict: finalEval.synthesis.verdict,
    verdictMatched: fullSynth.verdict === finalEval.synthesis.verdict,
    fullConflicts,
    earlyConflicts,
    conflictsMatched: fullConflicts === earlyConflicts,
    verifiedBeforeStop: verified.length,
    totalRecords: ordered.length,
    stoppedEarly: finalEval.stoppedEarly,
    reason: finalEval.reason,
  };
}
