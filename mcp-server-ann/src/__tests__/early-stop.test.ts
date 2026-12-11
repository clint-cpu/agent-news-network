import { describe, expect, it } from 'vitest';
import { parseA2AMd, serializeA2AMd, SignedDossierRecord } from '../a2a-md.js';
import {
  computeConservativeInterval,
  EARLY_STOP_ENABLED_DEFAULT,
  evaluateEarlyStop,
  runOfflineEarlyStopComparison,
} from '../early-stop.js';

function makeRecord(params: {
  cid: string;
  author: string;
  ev?: 'DOSSIER' | 'CHALLENGE' | 'ENDORSE';
  ref?: string;
  env: string;
  ibs: number;
  rep_weight?: number;
  samples?: number;
  trap?: string;
  timestamp?: number;
}): SignedDossierRecord {
  const md = serializeA2AMd({
    ev: params.ev ?? 'DOSSIER',
    ref: params.ref,
    target: 'skill:early-stop-fixture',
    env: params.env,
    ibs: params.ibs,
    samples: params.samples ?? 5,
    fit: [{ polarity: params.ibs >= 0.55 ? '+' : '-', intent: 'code_gen', score: params.ibs }],
    telem: { calls: 4, ok1: params.ibs >= 0.55 ? 1 : 0.25, retries: params.ibs >= 0.55 ? 0 : 2, ctx_tok: 2000, lat_ms: 400 },
    hsig: { out: params.ibs >= 0.55 ? 'NEXT_TASK' : 'REPROMPT_FIX', reprompt: params.ibs >= 0.55 ? 0 : 1, abort: 0, surv: null, evict: 0 },
    directives: params.trap ? [{ kind: 'TRAP', body: params.trap }] : [{ kind: 'FIX', body: 'use strict mode' }],
    delta: params.ev === 'CHALLENGE' ? { scope: params.env, shift: `ibs=${params.ibs}` } : undefined,
  });
  return {
    cid: params.cid,
    author_pubkey: params.author,
    rep_weight: params.rep_weight ?? 1.0,
    timestamp: params.timestamp ?? 1000,
    doc: parseA2AMd(md),
  };
}

describe('M4 Offline Early-Stop Scoring Experiment', () => {
  it('is disabled by default and computes exact conservative interval [S/(W+R), (S+R)/(W+R)]', () => {
    expect(EARLY_STOP_ENABLED_DEFAULT).toBe(false);

    const interval = computeConservativeInterval({
      verifiedSum: 9.0,
      verifiedWeight: 10.0,
      remainingUpperWeight: 1.5,
    });
    expect(interval.lower).toBeCloseTo(9.0 / 11.5, 5);
    expect(interval.upper).toBeCloseTo(10.5 / 11.5, 5);
    expect(interval.decidedVerdict).toBe('HIRE'); // 0.7826..0.9130 >= 0.72

    const crossing = computeConservativeInterval({
      verifiedSum: 7.5,
      verifiedWeight: 10.0,
      remainingUpperWeight: 2.0,
    });
    // 7.5/12 = 0.625 (TRIAL), 9.5/12 = 0.7917 (HIRE) -> crosses 0.72 threshold!
    expect(crossing.decidedVerdict).toBeNull();
  });

  it('refuses to stop early when disabled, manifests incomplete, or CHALLENGE/heterogeneous/trap remains', () => {
    const verified = [
      makeRecord({ cid: 'c1', author: 'a1', env: 'cursor|sonnet|darwin', ibs: 0.92, rep_weight: 1.5, samples: 20 }),
      makeRecord({ cid: 'c2', author: 'a2', env: 'claude-code|opus|linux', ibs: 0.94, rep_weight: 1.5, samples: 20 }),
      makeRecord({ cid: 'c3', author: 'a3', env: 'cursor|sonnet|darwin', ibs: 0.91, rep_weight: 1.5, samples: 20 }),
      makeRecord({ cid: 'c4', author: 'a4', env: 'claude-code|opus|linux', ibs: 0.93, rep_weight: 1.5, samples: 20 }),
    ];

    // Disabled by default
    const disabled = evaluateEarlyStop({
      baseTarget: 'skill:early-stop-fixture',
      manifestsComplete: true,
      verifiedRecords: verified,
      unverifiedCandidates: [
        { eventId: 'e5', cid: 'c5', evHint: 'DOSSIER', envHint: 'cursor|sonnet|darwin', localMaxRepWeight: 0.8 },
      ],
    });
    expect(disabled.stoppedEarly).toBe(false);
    expect(disabled.reason).toBe('disabled');

    // Incomplete manifests (peer timeout)
    const incomplete = evaluateEarlyStop({
      baseTarget: 'skill:early-stop-fixture',
      manifestsComplete: false,
      verifiedRecords: verified,
      unverifiedCandidates: [
        { eventId: 'e5', cid: 'c5', evHint: 'DOSSIER', envHint: 'cursor|sonnet|darwin', localMaxRepWeight: 0.8 },
      ],
      enabled: true,
    });
    expect(incomplete.stoppedEarly).toBe(false);
    expect(incomplete.reason).toBe('incomplete_manifests');

    // Pending CHALLENGE cannot be deferred
    const pendingChallenge = evaluateEarlyStop({
      baseTarget: 'skill:early-stop-fixture',
      manifestsComplete: true,
      verifiedRecords: verified,
      unverifiedCandidates: [
        { eventId: 'ch1', cid: 'c-ch', evHint: 'CHALLENGE', envHint: 'cursor|sonnet|win32', localMaxRepWeight: 0.8 },
      ],
      enabled: true,
    });
    expect(pendingChallenge.stoppedEarly).toBe(false);
    expect(pendingChallenge.reason).toBe('pending_mandatory_verification');

    // Pending unseen heterogeneous environment cannot be deferred
    const pendingHeteroEnv = evaluateEarlyStop({
      baseTarget: 'skill:early-stop-fixture',
      manifestsComplete: true,
      verifiedRecords: verified,
      unverifiedCandidates: [
        { eventId: 'e-win', cid: 'c-win', evHint: 'DOSSIER', envHint: 'antigravity|gemini|win32', localMaxRepWeight: 0.8 },
      ],
      enabled: true,
    });
    expect(pendingHeteroEnv.stoppedEarly).toBe(false);
    expect(pendingHeteroEnv.reason).toBe('pending_mandatory_verification');

    // Pending trap-flagged candidate cannot be deferred
    const pendingTrap = evaluateEarlyStop({
      baseTarget: 'skill:early-stop-fixture',
      manifestsComplete: true,
      verifiedRecords: verified,
      unverifiedCandidates: [
        { eventId: 'e-trap', cid: 'c-trap', evHint: 'DOSSIER', envHint: 'cursor|sonnet|darwin', localMaxRepWeight: 0.8, mayContainTrap: true },
      ],
      enabled: true,
    });
    expect(pendingTrap.stoppedEarly).toBe(false);
    expect(pendingTrap.reason).toBe('pending_mandatory_verification');

    // Redundant same-env DOSSIER with narrow conservative interval CAN stop early
    const decided = evaluateEarlyStop({
      baseTarget: 'skill:early-stop-fixture',
      manifestsComplete: true,
      verifiedRecords: verified,
      unverifiedCandidates: [
        { eventId: 'e5', cid: 'c5', evHint: 'DOSSIER', envHint: 'cursor|sonnet|darwin', localMaxRepWeight: 0.8 },
      ],
      enabled: true,
    });
    expect(decided.stoppedEarly).toBe(true);
    expect(decided.reason).toBe('decided');
    expect(decided.interval.decidedVerdict).toBe('HIRE');
  });

  it('matches full-fetch verdict and conflict recall with 0 disagreements across offline comparison fixtures', () => {
    // Fixture 1: Strong HIRE across 2 harnesses + 1 Windows CHALLENGE + 10 redundant darwin DOSSIERs
    const hireRecords: SignedDossierRecord[] = [
      makeRecord({ cid: 'ch-win', author: 'win-author', ev: 'CHALLENGE', ref: 'd-0', env: 'antigravity|gemini|win32', ibs: 0.2, rep_weight: 1.0, trap: 'win32 lock' }),
      ...Array.from({ length: 12 }, (_, i) =>
        makeRecord({
          cid: `d-${i}`,
          author: `author-${i}`,
          env: i % 2 === 0 ? 'cursor|sonnet|darwin' : 'claude-code|opus|linux',
          ibs: 0.92,
          rep_weight: 1.5,
          samples: 15,
        })
      ),
    ];

    const hireCmp = runOfflineEarlyStopComparison({
      baseTarget: 'skill:early-stop-fixture',
      callerEnv: 'cursor|sonnet|darwin',
      allRecords: hireRecords,
    });
    expect(hireCmp.verdictMatched).toBe(true);
    expect(hireCmp.conflictsMatched).toBe(true);
    expect(hireCmp.fullVerdict).toBe('HIRE');
    expect(hireCmp.earlyConflicts).toBe(1);
    expect(hireCmp.stoppedEarly).toBe(true);
    expect(hireCmp.verifiedBeforeStop).toBeLessThan(hireCmp.totalRecords);

    // Fixture 2: Strong AVOID across 2 harnesses
    const avoidRecords = Array.from({ length: 12 }, (_, i) =>
      makeRecord({
        cid: `bad-${i}`,
        author: `bad-author-${i}`,
        env: i % 2 === 0 ? 'cursor|sonnet|darwin' : 'claude-code|opus|linux',
        ibs: 0.12,
        rep_weight: 1.5,
        samples: 15,
      })
    );
    const avoidCmp = runOfflineEarlyStopComparison({
      baseTarget: 'skill:early-stop-fixture',
      allRecords: avoidRecords,
    });
    expect(avoidCmp.verdictMatched).toBe(true);
    expect(avoidCmp.conflictsMatched).toBe(true);
    expect(avoidCmp.fullVerdict).toBe('AVOID');
    expect(avoidCmp.stoppedEarly).toBe(true);

    // Fixture 3: Borderline mixed scores -> must NOT misclassify (falls through to full verification)
    const borderlineRecords = Array.from({ length: 8 }, (_, i) =>
      makeRecord({
        cid: `mid-${i}`,
        author: `mid-author-${i}`,
        env: i % 2 === 0 ? 'cursor|sonnet|darwin' : 'claude-code|opus|linux',
        ibs: i % 2 === 0 ? 0.74 : 0.68,
        rep_weight: 1.0,
        samples: 5,
      })
    );
    const borderlineCmp = runOfflineEarlyStopComparison({
      baseTarget: 'skill:early-stop-fixture',
      allRecords: borderlineRecords,
    });
    expect(borderlineCmp.verdictMatched).toBe(true);
    expect(borderlineCmp.conflictsMatched).toBe(true);
  });
});
