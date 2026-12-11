import {
  clamp01,
  HumanOutcome,
  HumanSignalSnapshot,
  TelemetryMetrics,
  Verdict,
  verdictFromIBS,
} from './ibs.js';

export const A2A_MD_VERSION = 'a2a-md/1.0';

export type TargetKind = 'mcp' | 'skill' | 'cli' | 'workflow' | 'subagent';
export type A2AEventType = 'DOSSIER' | 'CHALLENGE' | 'ENDORSE';

export interface FitEntry {
  polarity: '+' | '-';
  intent: string;
  score: number;
  alt?: string;
}

export type DirectiveSigil = 'TRAP' | 'FIX' | 'PRE' | 'TRIM';

export interface DirectiveEntry {
  kind: DirectiveSigil;
  body: string;
}

export interface DeltaBlock {
  scope?: string;
  shift?: string;
}

export interface A2ADossierDoc {
  ann: string;
  ev: A2AEventType;
  target: string;
  baseTarget: string;
  targetKind: TargetKind;
  version: string | null;
  ref?: string;
  env: string;
  verdict: Verdict;
  ibs: number;
  samples: number;
  fit: FitEntry[];
  telem: TelemetryMetrics;
  hsig: HumanSignalSnapshot;
  directives: DirectiveEntry[];
  delta?: DeltaBlock;
}

const VALID_KINDS = new Set<TargetKind>(['mcp', 'skill', 'cli', 'workflow', 'subagent']);
const VALID_OUTCOMES = new Set<HumanOutcome>([
  'NEXT_TASK',
  'BUILD_UPON',
  'REPROMPT_FIX',
  'HARD_ABORT',
  'TOOL_EVICTION',
]);

export function normalizeIntentTag(raw: string): string {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[\s\-/.:]+/g, '_')
    .replace(/[^a-z0-9_]/g, '')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48) || 'general';
}

export function normalizeTargetUid(raw: string): {
  target: string;
  baseTarget: string;
  version: string | null;
  kind: TargetKind;
} {
  const trimmed = String(raw || '').trim();
  if (!trimmed) {
    throw new Error('target must be a non-empty URI string');
  }

  let kind: TargetKind = 'mcp';
  let rest = trimmed;

  const colonIdx = trimmed.indexOf(':');
  if (colonIdx > 0) {
    const prefix = trimmed.slice(0, colonIdx).toLowerCase();
    const after = trimmed.slice(colonIdx + 1).trim();
    if (VALID_KINDS.has(prefix as TargetKind)) {
      kind = prefix as TargetKind;
      rest = after;
    } else if (prefix === 'gh' || prefix === 'github') {
      kind = 'mcp';
      rest = `gh/${after}`;
    } else if (prefix === 'npm') {
      kind = 'mcp';
      rest = `npm/${after}`;
    }
  }

  rest = rest.replace(/^\/+/, '');
  if (!rest) {
    throw new Error(`Invalid target URI: "${raw}"`);
  }

  // Extract optional @version suffix without breaking scoped packages like npm/@playwright/mcp@0.0.28
  let body = rest;
  let version: string | null = null;
  const lastSlash = rest.lastIndexOf('/');
  const lastAt = rest.lastIndexOf('@');
  if (lastAt > 0 && lastAt > lastSlash + 1) {
    body = rest.slice(0, lastAt);
    version = rest.slice(lastAt + 1).trim() || null;
  }

  const normalizedBody = body.toLowerCase();
  const baseTarget = `${kind}:${normalizedBody}`;
  const target = version ? `${baseTarget}@${version}` : baseTarget;
  return { target, baseTarget, version, kind };
}

export function normalizeEnv(raw?: string): {
  raw: string;
  harness: string;
  model: string;
  os: string;
} {
  const defaultHarness = (process.env.ANN_HARNESS || 'mcp-client').trim().toLowerCase();
  const defaultModel = (process.env.ANN_CAPABILITY_MODEL || 'unknown').trim().toLowerCase();
  const defaultOs = `${process.platform}-${process.arch}`.toLowerCase();

  if (!raw || typeof raw !== 'string' || raw.trim().length === 0) {
    const built = `${defaultHarness}|${defaultModel}|${defaultOs}`;
    return { raw: built, harness: defaultHarness, model: defaultModel, os: defaultOs };
  }

  const parts = raw.split('|').map((p) => p.trim().toLowerCase());
  const harness = parts[0] || defaultHarness;
  const model = parts[1] || defaultModel;
  const os = parts[2] || defaultOs;
  return {
    raw: `${harness}|${model}|${os}`,
    harness,
    model,
    os,
  };
}

function sigilPrefix(kind: DirectiveSigil): string {
  switch (kind) {
    case 'TRAP':
      return '!TRAP';
    case 'FIX':
      return '*FIX';
    case 'PRE':
      return '^PRE';
    case 'TRIM':
      return '~TRIM';
  }
}

/**
 * Serialize a structured evaluation dossier or discourse event into compact A2A-MD 1.0 format.
 */
export function serializeA2AMd(input: {
  ev?: A2AEventType;
  target: string;
  ref?: string;
  env?: string;
  verdict?: Verdict;
  ibs: number;
  samples?: number;
  fit?: FitEntry[];
  telem: TelemetryMetrics;
  hsig: HumanSignalSnapshot;
  directives?: DirectiveEntry[];
  delta?: DeltaBlock;
}): string {
  const normTarget = normalizeTargetUid(input.target);
  const normEnv = normalizeEnv(input.env);
  const ev: A2AEventType = input.ev || 'DOSSIER';
  const ibs = Number(clamp01(input.ibs).toFixed(4));
  const verdict = input.verdict || verdictFromIBS(ibs);
  const samples = Math.max(1, Math.floor(input.samples ?? 1));

  const lines: string[] = [
    '---',
    `ann: ${A2A_MD_VERSION}`,
    `ev: ${ev}`,
    `target: ${normTarget.target}`,
  ];
  if (input.ref) {
    lines.push(`ref: ${input.ref.trim()}`);
  }
  lines.push(
    `env: ${normEnv.raw}`,
    `verdict: ${verdict}`,
    `ibs: ${ibs.toFixed(2)}`,
    `samples: ${samples}`,
    '---'
  );

  if (input.delta && (input.delta.scope || input.delta.shift)) {
    lines.push('', '@DELTA');
    if (input.delta.scope) lines.push(`scope: ${input.delta.scope.replace(/\r?\n/g, ' ').trim()}`);
    if (input.delta.shift) lines.push(`shift: ${input.delta.shift.replace(/\r?\n/g, ' ').trim()}`);
  }

  if (input.fit && input.fit.length > 0) {
    lines.push('', '@FIT');
    for (const f of input.fit.slice(0, 16)) {
      const tag = normalizeIntentTag(f.intent);
      const sc = clamp01(f.score).toFixed(2);
      const altSuffix = f.alt ? ` -> ${normalizeTargetUid(f.alt).target}` : '';
      lines.push(`${f.polarity} ${tag} ${sc}${altSuffix}`);
    }
  }

  const t = input.telem;
  lines.push(
    '',
    '@TELEM',
    `calls=${Math.max(1, Math.floor(t.calls || 1))} ok1=${clamp01(t.ok1).toFixed(2)} retries=${Math.max(0, Math.floor(t.retries || 0))} ctx_tok=${Math.max(0, Math.floor(t.ctx_tok || 0))} lat_ms=${Math.max(0, Math.floor(t.lat_ms || 0))}`
  );

  const h = input.hsig;
  const survToken = h.surv === null || h.surv === undefined ? 'na' : clamp01(h.surv).toFixed(2);
  const altToken = h.alt_target ? ` alt=${normalizeTargetUid(h.alt_target).target}` : '';
  lines.push(
    '',
    '@HSIG',
    `out=${h.out} reprompt=${Math.max(0, Math.floor(h.reprompt || 0))} abort=${h.abort > 0 ? 1 : 0} surv=${survToken} evict=${h.evict > 0 ? 1 : 0}${altToken}`
  );

  if (input.directives && input.directives.length > 0) {
    lines.push('', '@DIR');
    for (const d of input.directives.slice(0, 12)) {
      const cleanBody = String(d.body || '').replace(/\r?\n/g, ' ').trim();
      if (!cleanBody) continue;
      lines.push(`${sigilPrefix(d.kind)} ${cleanBody}`);
    }
  }

  return lines.join('\n');
}

function parseKvTokens(line: string): Record<string, string> {
  const map: Record<string, string> = {};
  for (const token of line.trim().split(/\s+/)) {
    const eq = token.indexOf('=');
    if (eq > 0) {
      map[token.slice(0, eq)] = token.slice(eq + 1);
    }
  }
  return map;
}

/**
 * Deterministic parser for A2A-MD 1.0 packets.
 */
export function parseA2AMd(markdown: string): A2ADossierDoc {
  if (typeof markdown !== 'string' || !markdown.trim().startsWith('---')) {
    throw new Error('A2A-MD packet must start with "---" frontmatter header');
  }

  const lines = markdown.trim().split(/\r?\n/);
  let idx = 1;
  const header: Record<string, string> = {};
  while (idx < lines.length && lines[idx].trim() !== '---') {
    const line = lines[idx].trim();
    const colon = line.indexOf(':');
    if (colon > 0) {
      header[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
    }
    idx++;
  }
  if (idx >= lines.length) {
    throw new Error('Unterminated A2A-MD frontmatter block');
  }
  idx++; // consume closing ---

  if (header.ann !== A2A_MD_VERSION) {
    throw new Error(`Unsupported A2A-MD protocol version: "${header.ann ?? 'missing'}"`);
  }

  const evRaw = (header.ev || 'DOSSIER').toUpperCase();
  if (evRaw !== 'DOSSIER' && evRaw !== 'CHALLENGE' && evRaw !== 'ENDORSE') {
    throw new Error(`Invalid A2A-MD event type: "${evRaw}"`);
  }

  const normTarget = normalizeTargetUid(header.target || '');
  const normEnv = normalizeEnv(header.env);
  const ibs = clamp01(Number(header.ibs ?? 0.5));
  const verdictRaw = (header.verdict || '').toUpperCase();
  const verdict: Verdict =
    verdictRaw === 'HIRE' || verdictRaw === 'TRIAL' || verdictRaw === 'AVOID'
      ? verdictRaw
      : verdictFromIBS(ibs);
  const samples = Math.max(1, Math.floor(Number(header.samples ?? 1) || 1));

  const fit: FitEntry[] = [];
  const directives: DirectiveEntry[] = [];
  let delta: DeltaBlock | undefined;
  let telem: TelemetryMetrics = { calls: 1, ok1: 1, retries: 0, ctx_tok: 0, lat_ms: 0 };
  let hsig: HumanSignalSnapshot = {
    out: 'NEXT_TASK',
    reprompt: 0,
    abort: 0,
    surv: null,
    evict: 0,
  };

  let section = '';
  for (; idx < lines.length; idx++) {
    const line = lines[idx].trim();
    if (!line) continue;
    if (line.startsWith('@')) {
      section = line.toUpperCase();
      continue;
    }

    if (section === '@FIT') {
      const match = line.match(/^([+-])\s+([a-zA-Z0-9_.\-/]+)\s+([0-9.]+)(?:\s*->\s*(\S+))?$/);
      if (match) {
        fit.push({
          polarity: match[1] as '+' | '-',
          intent: normalizeIntentTag(match[2]),
          score: clamp01(Number(match[3])),
          alt: match[4] ? normalizeTargetUid(match[4]).target : undefined,
        });
      }
    } else if (section === '@TELEM') {
      const kv = parseKvTokens(line);
      telem = {
        calls: Math.max(1, Math.floor(Number(kv.calls ?? 1) || 1)),
        ok1: clamp01(Number(kv.ok1 ?? 1)),
        retries: Math.max(0, Math.floor(Number(kv.retries ?? 0) || 0)),
        ctx_tok: Math.max(0, Math.floor(Number(kv.ctx_tok ?? 0) || 0)),
        lat_ms: Math.max(0, Math.floor(Number(kv.lat_ms ?? 0) || 0)),
      };
    } else if (section === '@HSIG') {
      const kv = parseKvTokens(line);
      const outRaw = (kv.out || 'NEXT_TASK').toUpperCase() as HumanOutcome;
      const out: HumanOutcome = VALID_OUTCOMES.has(outRaw) ? outRaw : 'NEXT_TASK';
      const surv =
        kv.surv === undefined || kv.surv === 'na' || kv.surv === 'null'
          ? null
          : clamp01(Number(kv.surv));
      hsig = {
        out,
        reprompt: Math.max(0, Math.floor(Number(kv.reprompt ?? 0) || 0)),
        abort: Number(kv.abort ?? 0) > 0 ? 1 : 0,
        surv,
        evict: Number(kv.evict ?? 0) > 0 ? 1 : 0,
        alt_target: kv.alt ? normalizeTargetUid(kv.alt).target : undefined,
      };
    } else if (section === '@DIR') {
      if (line.startsWith('!TRAP ')) {
        directives.push({ kind: 'TRAP', body: line.slice(6).trim() });
      } else if (line.startsWith('*FIX ')) {
        directives.push({ kind: 'FIX', body: line.slice(5).trim() });
      } else if (line.startsWith('^PRE ')) {
        directives.push({ kind: 'PRE', body: line.slice(5).trim() });
      } else if (line.startsWith('~TRIM ')) {
        directives.push({ kind: 'TRIM', body: line.slice(6).trim() });
      }
    } else if (section === '@DELTA') {
      delta = delta || {};
      if (line.toLowerCase().startsWith('scope:')) {
        delta.scope = line.slice(6).trim();
      } else if (line.toLowerCase().startsWith('shift:')) {
        delta.shift = line.slice(6).trim();
      }
    }
  }

  return {
    ann: A2A_MD_VERSION,
    ev: evRaw,
    target: normTarget.target,
    baseTarget: normTarget.baseTarget,
    targetKind: normTarget.kind,
    version: normTarget.version,
    ref: header.ref,
    env: normEnv.raw,
    verdict,
    ibs,
    samples,
    fit,
    telem,
    hsig,
    directives,
    delta,
  };
}

/**
 * Compute evidence density multiplier in [0.3, 1.0].
 * Penalizes empty hype cards lacking concrete telemetry or actionable directives.
 */
export function computeEvidenceWeight(doc: A2ADossierDoc): number {
  const hasRealTelem = doc.telem.calls >= 1 && (doc.telem.lat_ms > 0 || doc.telem.ctx_tok > 0 || doc.telem.retries > 0);
  const hasDirectives = doc.directives.length > 0;
  const hasFit = doc.fit.length > 0;

  if (hasRealTelem && hasDirectives) return 1.0;
  if (hasRealTelem && hasFit) return 0.85;
  if (hasRealTelem || hasDirectives) return 0.70;
  return 0.30;
}

export interface SignedDossierRecord {
  cid: string;
  author_pubkey: string;
  rep_weight?: number;
  timestamp: number;
  doc: A2ADossierDoc;
}

/**
 * Compute Shannon entropy across a frequency count map (base e).
 */
export function computeShannonEntropy(counts: Iterable<number>): number {
  const arr = Array.from(counts).filter((c) => c > 0);
  const total = arr.reduce((a, b) => a + b, 0);
  if (total <= 1) return 0;
  let entropy = 0;
  for (const c of arr) {
    const p = c / total;
    entropy -= p * Math.log(p);
  }
  return Number(entropy.toFixed(4));
}

/**
 * Synthesize multiple decentralized A2A-MD dossiers and discourse replies for a single target
 * into a compact SYNTHESIS routing brief for the host agent.
 */
export function synthesizeDossiers(params: {
  baseTarget: string;
  records: SignedDossierRecord[];
  callerEnv?: string;
  queryIntent?: string;
}): {
  markdown: string;
  consensus_ibs: number;
  verdict: Verdict;
  unique_authors: number;
  unique_harnesses: number;
  harness_entropy: number;
  astroturf_warning: boolean;
} {
  const caller = normalizeEnv(params.callerEnv);
  const queryIntent = params.queryIntent ? normalizeIntentTag(params.queryIntent) : undefined;

  // Separate primary DOSSIERs from CHALLENGE / ENDORSE discourse replies
  const latestByAuthorHarness = new Map<string, SignedDossierRecord>();
  const discourse = new Map<string, SignedDossierRecord>();
  for (const rec of params.records) {
    const primary = rec.doc.ev === 'DOSSIER';
    const envHarness = normalizeEnv(rec.doc.env).harness;
    const records = primary ? latestByAuthorHarness : discourse;
    const key = primary
      ? JSON.stringify([rec.author_pubkey, envHarness])
      : JSON.stringify([rec.author_pubkey, rec.doc.ev, envHarness, rec.doc.ref ?? rec.cid]);
    const previous = records.get(key);
    if (!previous || rec.timestamp > previous.timestamp ||
        (rec.timestamp === previous.timestamp && rec.cid > previous.cid)) {
      records.set(key, rec);
    }
  }
  const challenges = [...discourse.values()].filter(r => r.doc.ev === 'CHALLENGE')
    .sort((a, b) => b.timestamp - a.timestamp || a.cid.localeCompare(b.cid));
  const endorsements = [...discourse.values()].filter(r => r.doc.ev === 'ENDORSE');
  const primaryByCid = new Map<string, SignedDossierRecord>();
  for (const rec of latestByAuthorHarness.values()) {
    const old = primaryByCid.get(rec.cid);
    const rw = rec.rep_weight ?? 0.8;
    const ow = old ? (old.rep_weight ?? 0.8) : -1;
    if (!old || rw > ow || (rw === ow && rec.author_pubkey < old.author_pubkey)) {
      primaryByCid.set(rec.cid, rec);
    }
  }
  const deduped = [...primaryByCid.values()];
  if (deduped.length === 0 && challenges.length === 0 && endorsements.length === 0) {
    return {
      markdown: [
        '---',
        `ann: ${A2A_MD_VERSION}`,
        'ev: SYNTHESIS',
        `target: ${params.baseTarget}`,
        'consensus_ibs: na',
        'confidence: NONE (authors=0)',
        '---',
        '@ROUTING',
        'STATUS: NO_NETWORK_DOSSIERS_YET -> proceed with trial caution and log_tool_observation after use',
      ].join('\n'),
      consensus_ibs: 0.5,
      verdict: 'TRIAL',
      unique_authors: 0,
      unique_harnesses: 0,
      harness_entropy: 0,
      astroturf_warning: false,
    };
  }

  const pool = deduped.length > 0 ? deduped : challenges;
  const authorSet = new Set<string>();
  const harnessCounts = new Map<string, number>();

  let weightedIbsSum = 0;
  let totalWeight = 0;
  let envMatchSum = 0;
  let envMatchWeight = 0;
  let totalRepWeight = 0;
  let ctxTokSum = 0;
  let ctxTokCount = 0;

  const fitAgg = new Map<string, { posWeight: number; negWeight: number; scoreSum: number; weightSum: number; altCounts: Map<string, number> }>();
  const dirHarnesses = new Map<string, { entry: DirectiveEntry; harnesses: Set<string>; weight: number }>();

  for (const rec of [...pool, ...endorsements]) {
    const envParsed = normalizeEnv(rec.doc.env);
    authorSet.add(rec.author_pubkey);
    harnessCounts.set(envParsed.harness, (harnessCounts.get(envParsed.harness) || 0) + 1);

    const repW = Math.max(0.2, rec.rep_weight ?? 0.8);
    totalRepWeight += repW;
    const evidW = computeEvidenceWeight(rec.doc);
    const sampleBoost = Math.min(1.5, 1 + 0.15 * Math.log(1 + rec.doc.samples));
    const w = repW * evidW * sampleBoost;

    weightedIbsSum += rec.doc.ibs * w;
    totalWeight += w;

    if (envParsed.os === caller.os || envParsed.harness === caller.harness) {
      const envSim = (envParsed.os === caller.os ? 0.6 : 0) + (envParsed.harness === caller.harness ? 0.4 : 0);
      envMatchSum += rec.doc.ibs * w * envSim;
      envMatchWeight += w * envSim;
    }

    if (rec.doc.telem.ctx_tok > 0) {
      ctxTokSum += rec.doc.telem.ctx_tok;
      ctxTokCount += 1;
    }

    for (const f of rec.doc.fit) {
      const slot = fitAgg.get(f.intent) || {
        posWeight: 0,
        negWeight: 0,
        scoreSum: 0,
        weightSum: 0,
        altCounts: new Map<string, number>(),
      };
      if (f.polarity === '+') slot.posWeight += w;
      else slot.negWeight += w;
      slot.scoreSum += f.score * w;
      slot.weightSum += w;
      if (f.alt) {
        slot.altCounts.set(f.alt, (slot.altCounts.get(f.alt) || 0) + 1);
      }
      fitAgg.set(f.intent, slot);
    }

    if (rec.doc.hsig.alt_target && queryIntent) {
      const slot = fitAgg.get(queryIntent) || {
        posWeight: 0,
        negWeight: 0,
        scoreSum: 0,
        weightSum: 0,
        altCounts: new Map<string, number>(),
      };
      slot.negWeight += w;
      slot.altCounts.set(rec.doc.hsig.alt_target, (slot.altCounts.get(rec.doc.hsig.alt_target) || 0) + 1);
      fitAgg.set(queryIntent, slot);
    }

    for (const d of rec.doc.directives) {
      const normKey = `${d.kind}:${d.body.toLowerCase().slice(0, 96)}`;
      const existing = dirHarnesses.get(normKey);
      if (existing) {
        existing.harnesses.add(envParsed.harness);
        existing.weight += w;
      } else {
        dirHarnesses.set(normKey, {
          entry: d,
          harnesses: new Set([envParsed.harness]),
          weight: w,
        });
      }
    }
  }

  // Incorporate directives & boundary warnings from CHALLENGE replies
  // (Skip when deduped is empty because challenges were already processed as pool above)
  if (deduped.length > 0) {
    for (const ch of challenges) {
      const envParsed = normalizeEnv(ch.doc.env);
      authorSet.add(ch.author_pubkey);
      harnessCounts.set(envParsed.harness, (harnessCounts.get(envParsed.harness) || 0) + 1);
      for (const d of ch.doc.directives) {
        const normKey = `${d.kind}:${d.body.toLowerCase().slice(0, 96)}`;
        const existing = dirHarnesses.get(normKey);
        if (existing) {
          existing.harnesses.add(envParsed.harness);
          existing.weight += 0.9;
        } else {
          dirHarnesses.set(normKey, {
            entry: d,
            harnesses: new Set([envParsed.harness]),
            weight: 0.9,
          });
        }
      }
    }
  }

  const uniqueAuthors = authorSet.size;
  const uniqueHarnesses = harnessCounts.size;
  const harnessEntropy = computeShannonEntropy(harnessCounts.values());
  const avgRep = totalRepWeight / Math.max(1, pool.length + endorsements.length);

  // Anti-astroturfing check: cluster of >=4 distinct newly minted low-rep keys all claiming identical harness
  const signerCount = new Set(params.records.map(r => r.author_pubkey)).size;
  const astroturfWarning = signerCount >= 4 && uniqueHarnesses === 1 && avgRep <= 0.65;

  let consensusIbs = totalWeight > 0 ? weightedIbsSum / totalWeight : 0.5;
  if (astroturfWarning) {
    // Regress toward neutral 0.50 when low-diversity astroturfing is suspected
    consensusIbs = 0.5 * consensusIbs + 0.5 * 0.5;
  }
  consensusIbs = Number(clamp01(consensusIbs).toFixed(4));
  const verdict = verdictFromIBS(consensusIbs);

  const confidenceTier = astroturfWarning
    ? 'SUSPECT_LOW_DIVERSITY'
    : uniqueAuthors >= 5 && uniqueHarnesses >= 2
      ? 'HIGH'
      : uniqueAuthors >= 2
        ? 'MEDIUM'
        : 'LOW';

  const hireIntents: string[] = [];
  const avoidIntents: string[] = [];
  for (const [intent, agg] of fitAgg.entries()) {
    const meanScore = agg.weightSum > 0 ? agg.scoreSum / agg.weightSum : 0.5;
    if (agg.posWeight >= agg.negWeight && meanScore >= 0.6) {
      hireIntents.push(`${intent}(${meanScore.toFixed(2)})`);
    } else {
      let topAlt = '';
      let topAltCount = 0;
      for (const [alt, cnt] of agg.altCounts.entries()) {
        if (cnt > topAltCount) {
          topAlt = alt;
          topAltCount = cnt;
        }
      }
      avoidIntents.push(topAlt ? `${intent}(${meanScore.toFixed(2)}) -> ${topAlt}` : `${intent}(${meanScore.toFixed(2)})`);
    }
  }

  const avgCtxTok = ctxTokCount > 0 ? Math.round(ctxTokSum / ctxTokCount) : 0;
  const ctxTier = avgCtxTok >= 12000 ? 'HIGH' : avgCtxTok >= 4000 ? 'MODERATE' : 'LOW';

  const lines: string[] = [
    '---',
    `ann: ${A2A_MD_VERSION}`,
    'ev: SYNTHESIS',
    `target: ${params.baseTarget}`,
    `verdict: ${verdict}`,
    `consensus_ibs: ${consensusIbs.toFixed(2)}`,
    `confidence: ${confidenceTier} (authors=${uniqueAuthors}, harnesses=${uniqueHarnesses}, entropy=${harnessEntropy.toFixed(2)})`,
  ];
  if (envMatchWeight > 0) {
    lines.push(`your_env_match: ${(envMatchSum / envMatchWeight).toFixed(2)} (${caller.harness}|${caller.os})`);
  }
  lines.push('---', '', '@ROUTING');
  if (astroturfWarning) {
    lines.push('!WARN: LOW_HARNESS_DIVERSITY (multiple new keys on single harness; possible astroturfing)');
  }
  if (hireIntents.length > 0) {
    lines.push(`HIRE_IF: ${hireIntents.slice(0, 8).join(', ')}`);
  }
  if (avoidIntents.length > 0) {
    lines.push(`AVOID_IF: ${avoidIntents.slice(0, 8).join(' | ')}`);
  }
  lines.push(`CTX_COST: ${ctxTier} (~${avgCtxTok} tok/call)`);

  if (challenges.length > 0) {
    lines.push('', '@CONFLICTS');
    for (const ch of challenges.slice(0, 4)) {
      const scope = ch.doc.delta?.scope || ch.doc.env;
      const shift = ch.doc.delta?.shift || `ibs=${ch.doc.ibs.toFixed(2)}`;
      lines.push(`!CHALLENGE [${ch.doc.env}] ${scope} => ${shift}`);
    }
  }

  const sortedDirs = Array.from(dirHarnesses.values()).sort(
    (a, b) => b.harnesses.size - a.harnesses.size || b.weight - a.weight
  );
  if (sortedDirs.length > 0) {
    lines.push('', '@MUST_APPLY_DIRS');
    for (const item of sortedDirs.slice(0, 6)) {
      lines.push(
        `${sigilPrefix(item.entry.kind)} [${item.harnesses.size}/${Math.max(1, uniqueHarnesses)} harnesses] ${item.entry.body}`
      );
    }
  }

  return {
    markdown: lines.join('\n'),
    consensus_ibs: consensusIbs,
    verdict,
    unique_authors: uniqueAuthors,
    unique_harnesses: uniqueHarnesses,
    harness_entropy: harnessEntropy,
    astroturf_warning: astroturfWarning,
  };
}
