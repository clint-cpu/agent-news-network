import crypto from 'crypto';
import fs from 'fs';

export type HumanOutcome =
  | 'NEXT_TASK'
  | 'BUILD_UPON'
  | 'REPROMPT_FIX'
  | 'HARD_ABORT'
  | 'TOOL_EVICTION';

export type Verdict = 'HIRE' | 'TRIAL' | 'AVOID';

export interface TelemetryMetrics {
  calls: number;
  ok1: number;
  retries: number;
  ctx_tok: number;
  lat_ms: number;
}

export interface HumanSignalSnapshot {
  out: HumanOutcome;
  reprompt: number;
  abort: number;
  surv: number | null;
  evict: number;
  alt_target?: string;
}

export interface RetentionStats {
  distinct_sessions: number;
  recent_evict_rate: number;
}

export interface IBSResult {
  ibs: number;
  verdict: Verdict;
  components: {
    s_conv: number;
    s_surv: number | null;
    s_exec: number;
    s_ret: number;
    c_veto: number;
  };
}

export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

export function verdictFromIBS(ibs: number): Verdict {
  if (ibs >= 0.72) return 'HIRE';
  if (ibs >= 0.40) return 'TRIAL';
  return 'AVOID';
}

/**
 * Dimension 1: Conversational steering & human intervention score S_conv in [0, 1].
 */
export function computeConversationalScore(hsig: HumanSignalSnapshot): number {
  if (hsig.evict > 0 || hsig.out === 'TOOL_EVICTION') {
    return 0;
  }

  let score = 1.0;
  switch (hsig.out) {
    case 'NEXT_TASK':
      score = 1.0 - 0.30 * Math.max(0, hsig.reprompt);
      break;
    case 'BUILD_UPON':
      score = 0.95 - 0.25 * Math.max(0, hsig.reprompt);
      break;
    case 'REPROMPT_FIX': {
      const turns = Math.max(1, hsig.reprompt);
      score = Math.max(0.10, 1.0 - 0.30 * turns);
      break;
    }
    case 'HARD_ABORT':
      score = 0.45 - 0.20 * Math.max(0, hsig.reprompt);
      break;
  }

  if (hsig.abort > 0 && hsig.out !== 'HARD_ABORT') {
    score -= 0.55;
  }

  return clamp01(score);
}

/**
 * Dimension 3: Execution friction & context tax score S_exec in [0, 1].
 */
export function computeExecutionScore(telem: TelemetryMetrics): number {
  const ok1 = clamp01(telem.ok1);
  const excessTokens = Math.max(0, (telem.ctx_tok || 0) - 4000);
  const ctxFactor = Math.exp(-excessTokens / 16000);
  const retryFactor = 1 / (1 + 0.5 * Math.max(0, telem.retries || 0));

  return clamp01(0.50 * ok1 + 0.30 * ctxFactor + 0.20 * retryFactor);
}

/**
 * Dimension 4: Cross-session retention score S_ret in [0, 1].
 */
export function computeRetentionScore(ret: RetentionStats): number {
  const sessions = Math.max(1, ret.distinct_sessions || 1);
  const base = Math.min(1.0, 0.4 + 0.2 * Math.log(1 + sessions));
  const evictPenalty = 1 - clamp01(ret.recent_evict_rate || 0);
  return clamp01(base * evictPenalty);
}

/**
 * Deterministic Implicit Behavioral Score (IBS) calculator.
 * Host agents only supply observable counters/enums; ANN computes IBS deterministically.
 */
export function computeIBS(params: {
  hsig: HumanSignalSnapshot;
  telem: TelemetryMetrics;
  ret?: RetentionStats;
}): IBSResult {
  const { hsig, telem } = params;
  const isEvicted = hsig.evict > 0 || hsig.out === 'TOOL_EVICTION';
  const ret: RetentionStats = params.ret ?? {
    distinct_sessions: 1,
    recent_evict_rate: isEvicted ? 1 : 0,
  };

  const s_conv = computeConversationalScore(hsig);
  const s_exec = computeExecutionScore(telem);
  const s_ret = computeRetentionScore(ret);

  const hasSurvival = hsig.surv !== null && hsig.surv !== undefined && Number.isFinite(hsig.surv);
  const s_surv = hasSurvival ? clamp01(hsig.surv as number) : null;

  let raw: number;
  if (s_surv !== null) {
    raw = 0.45 * s_conv + 0.25 * s_surv + 0.20 * s_exec + 0.10 * s_ret;
  } else {
    // Query/read-only tool without file mutations: redistribute 0.25 weight across conv & exec
    raw = 0.60 * s_conv + 0.30 * s_exec + 0.10 * s_ret;
  }

  let c_veto = 1.0;
  if (isEvicted) {
    c_veto = 0.15;
  } else if (s_surv !== null && s_surv < 0.20) {
    c_veto = 0.28;
  }

  const ibs = Number(Math.min(c_veto, clamp01(raw)).toFixed(4));
  return {
    ibs,
    verdict: verdictFromIBS(ibs),
    components: {
      s_conv: Number(s_conv.toFixed(4)),
      s_surv: s_surv !== null ? Number(s_surv.toFixed(4)) : null,
      s_exec: Number(s_exec.toFixed(4)),
      s_ret: Number(s_ret.toFixed(4)),
      c_veto,
    },
  };
}

const MAX_SNAPSHOT_FILE_BYTES = 2 * 1024 * 1024;
const MAX_LINES_PER_FILE = 2000;

export function hashSourceLines(content: string): string[] {
  const lines = content.split(/\r?\n/);
  const hashes: string[] = [];
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) continue;
    const hash = crypto.createHash('sha256').update(trimmed).digest('hex').slice(0, 16);
    hashes.push(hash);
    if (hashes.length >= MAX_LINES_PER_FILE) break;
  }
  return hashes;
}

/**
 * Capture privacy-safe truncated line hashes of touched workspace files at t0.
 * Never persists raw user source code into SQLite.
 */
export function captureFileSnapshot(filePaths: string[]): Record<string, string[]> {
  const snapshot: Record<string, string[]> = {};
  for (const rawPath of filePaths.slice(0, 25)) {
    if (typeof rawPath !== 'string' || rawPath.trim().length === 0) continue;
    try {
      const stat = fs.statSync(rawPath);
      if (!stat.isFile() || stat.size > MAX_SNAPSHOT_FILE_BYTES) continue;
      const text = fs.readFileSync(rawPath, 'utf8');
      const hashes = hashSourceLines(text);
      if (hashes.length > 0) {
        snapshot[rawPath] = hashes;
      }
    } catch {
      // Ignore unreadable or missing paths
    }
  }
  return snapshot;
}

/**
 * Compute Dimension 2: Artifact Survival Ratio S_surv in [0, 1] by comparing t0 line hashes
 * against current file contents (or an explicit map of current hashes).
 */
export function computeSnapshotSurvival(
  initialSnapshot: Record<string, string[]>,
  currentSnapshotOverride?: Record<string, string[]>
): number | null {
  const entries = Object.entries(initialSnapshot || {});
  if (entries.length === 0) return null;

  let totalInitial = 0;
  let totalSurvived = 0;

  for (const [filePath, initialHashes] of entries) {
    if (!Array.isArray(initialHashes) || initialHashes.length === 0) continue;
    totalInitial += initialHashes.length;

    let currentHashes: string[] = [];
    if (currentSnapshotOverride) {
      currentHashes = currentSnapshotOverride[filePath] ?? [];
    } else {
      try {
        const stat = fs.statSync(filePath);
        if (stat.isFile() && stat.size <= MAX_SNAPSHOT_FILE_BYTES) {
          currentHashes = hashSourceLines(fs.readFileSync(filePath, 'utf8'));
        }
      } catch {
        // File was deleted or rolled back -> 0 surviving lines for this file
        currentHashes = [];
      }
    }

    // Multiset intersection so duplicate structural lines are counted accurately
    const counts = new Map<string, number>();
    for (const h of currentHashes) {
      counts.set(h, (counts.get(h) || 0) + 1);
    }
    for (const h of initialHashes) {
      const rem = counts.get(h) || 0;
      if (rem > 0) {
        totalSurvived += 1;
        counts.set(h, rem - 1);
      }
    }
  }

  if (totalInitial === 0) return null;
  return Number(clamp01(totalSurvived / totalInitial).toFixed(4));
}
