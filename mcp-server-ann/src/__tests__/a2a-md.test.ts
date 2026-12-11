import { describe, expect, it } from 'vitest';
import {
  computeEvidenceWeight,
  normalizeIntentTag,
  normalizeTargetUid,
  parseA2AMd,
  serializeA2AMd,
  SignedDossierRecord,
  synthesizeDossiers,
} from '../a2a-md.js';

describe('A2A-MD 1.0 Grammar & Synthesizer', () => {
  it('normalizes scoped npm and skill target URIs without mangling @scope', () => {
    const scoped = normalizeTargetUid('mcp:npm/@Playwright/MCP@0.0.28');
    expect(scoped.kind).toBe('mcp');
    expect(scoped.baseTarget).toBe('mcp:npm/@playwright/mcp');
    expect(scoped.target).toBe('mcp:npm/@playwright/mcp@0.0.28');
    expect(scoped.version).toBe('0.0.28');

    const unscopedSkill = normalizeTargetUid('skill:embedded-captions');
    expect(unscopedSkill.kind).toBe('skill');
    expect(unscopedSkill.baseTarget).toBe('skill:embedded-captions');
    expect(unscopedSkill.version).toBeNull();
  });

  it('round-trips DOSSIER and CHALLENGE packets cleanly', () => {
    const md = serializeA2AMd({
      ev: 'DOSSIER',
      target: 'mcp:npm/@playwright/mcp@0.0.28',
      env: 'cursor|claude-sonnet-4|darwin-arm64',
      ibs: 0.87,
      samples: 5,
      fit: [
        { polarity: '+', intent: 'SPA Interactive Debug', score: 0.93 },
        { polarity: '-', intent: 'static_doc_fetch', score: 0.16, alt: 'cli:curl' },
      ],
      telem: { calls: 12, ok1: 0.75, retries: 3, ctx_tok: 9200, lat_ms: 1850 },
      hsig: { out: 'NEXT_TASK', reprompt: 0, abort: 0, surv: 0.94, evict: 0 },
      directives: [
        { kind: 'TRAP', body: 'full DOM snapshot => ctx_tok>40000' },
        { kind: 'FIX', body: 'scope selector to main container' },
      ],
    });

    const parsed = parseA2AMd(md);
    expect(parsed.ev).toBe('DOSSIER');
    expect(parsed.baseTarget).toBe('mcp:npm/@playwright/mcp');
    expect(parsed.version).toBe('0.0.28');
    expect(parsed.verdict).toBe('HIRE');
    expect(parsed.samples).toBe(5);
    expect(parsed.fit).toHaveLength(2);
    expect(parsed.fit[0]).toEqual({
      polarity: '+',
      intent: normalizeIntentTag('SPA Interactive Debug'),
      score: 0.93,
      alt: undefined,
    });
    expect(parsed.fit[1].alt).toBe('cli:curl');
    expect(parsed.telem.ctx_tok).toBe(9200);
    expect(parsed.hsig.surv).toBe(0.94);
    expect(parsed.directives).toHaveLength(2);
    expect(computeEvidenceWeight(parsed)).toBe(1.0);
  });

  it('synthesizes cross-harness consensus, surfaces CHALLENGE conflicts, and deduplicates per author+harness', () => {
    const docMac = parseA2AMd(
      serializeA2AMd({
        ev: 'DOSSIER',
        target: 'mcp:npm/@playwright/mcp@0.0.28',
        env: 'cursor|claude-sonnet-4|darwin-arm64',
        ibs: 0.88,
        samples: 4,
        fit: [
          { polarity: '+', intent: 'spa_debug', score: 0.91 },
          { polarity: '-', intent: 'static_fetch', score: 0.15, alt: 'cli:curl' },
        ],
        telem: { calls: 8, ok1: 0.75, retries: 2, ctx_tok: 9000, lat_ms: 1800 },
        hsig: { out: 'NEXT_TASK', reprompt: 0, abort: 0, surv: null, evict: 0 },
        directives: [{ kind: 'FIX', body: 'scope selector to avoid full DOM bloat' }],
      })
    );

    const docAgy = parseA2AMd(
      serializeA2AMd({
        ev: 'DOSSIER',
        target: 'mcp:npm/@playwright/mcp@0.0.28',
        env: 'antigravity|gemini-4|darwin-arm64',
        ibs: 0.84,
        samples: 3,
        fit: [{ polarity: '+', intent: 'spa_debug', score: 0.86 }],
        telem: { calls: 5, ok1: 0.8, retries: 1, ctx_tok: 8200, lat_ms: 1600 },
        hsig: { out: 'BUILD_UPON', reprompt: 0, abort: 0, surv: null, evict: 0 },
        directives: [{ kind: 'FIX', body: 'scope selector to avoid full DOM bloat' }],
      })
    );

    const docWinChallenge = parseA2AMd(
      serializeA2AMd({
        ev: 'CHALLENGE',
        target: 'mcp:npm/@playwright/mcp@0.0.28',
        ref: 'cid-mac-1',
        env: 'claude-code|claude-opus-4|win32-x64',
        ibs: 0.24,
        samples: 2,
        telem: { calls: 4, ok1: 0.25, retries: 3, ctx_tok: 2000, lat_ms: 6000 },
        hsig: { out: 'TOOL_EVICTION', reprompt: 1, abort: 1, surv: null, evict: 1 },
        delta: {
          scope: 'WHEN env.os=win32-x64',
          shift: 'spa_debug 0.88 -> 0.24',
        },
        directives: [{ kind: 'TRAP', body: 'win32 persistent user_data_dir causes EBUSY lock' }],
      })
    );

    const records: SignedDossierRecord[] = [
      // Duplicate older dossier from pubkey-1 on cursor should be superseded
      { cid: 'cid-mac-old', author_pubkey: 'pubkey-1', rep_weight: 1.0, timestamp: 1000, doc: { ...docMac, ibs: 0.40 } },
      { cid: 'cid-mac-1', author_pubkey: 'pubkey-1', rep_weight: 1.0, timestamp: 2000, doc: docMac },
      { cid: 'cid-agy-1', author_pubkey: 'pubkey-2', rep_weight: 1.0, timestamp: 2500, doc: docAgy },
      { cid: 'cid-win-ch', author_pubkey: 'pubkey-3', rep_weight: 1.0, timestamp: 3000, doc: docWinChallenge },
    ];

    const synth = synthesizeDossiers({
      baseTarget: 'mcp:npm/@playwright/mcp',
      records,
      callerEnv: 'antigravity|gemini-4|darwin-arm64',
      queryIntent: 'spa_debug',
    });

    expect(synth.verdict).toBe('HIRE');
    expect(synth.consensus_ibs).toBeGreaterThan(0.8);
    expect(synth.unique_authors).toBe(3);
    expect(synth.unique_harnesses).toBe(3);
    expect(synth.astroturf_warning).toBe(false);
    expect(synth.markdown).toContain('HIRE_IF: spa_debug');
    expect(synth.markdown).toContain('AVOID_IF: static_fetch(0.15) -> cli:curl');
    expect(synth.markdown).toContain('@CONFLICTS');
    expect(synth.markdown).toContain('WHEN env.os=win32-x64 => spa_debug 0.88 -> 0.24');
    expect(synth.markdown).toContain('[2/3 harnesses] scope selector to avoid full DOM bloat');
  });

  it('flags low-diversity astroturfing when >=4 new low-rep keys spam identical harness reviews', () => {
    const records: SignedDossierRecord[] = Array.from({ length: 5 }, (_, i) => ({
      cid: `spam-${i}`,
      author_pubkey: `sybil-key-${i}`,
      rep_weight: 0.5,
      timestamp: 1000 + i,
      doc: parseA2AMd(
        serializeA2AMd({
          ev: 'DOSSIER',
          target: 'mcp:npm/shady-tool',
          env: 'cursor|unknown|linux-x64',
          ibs: 0.99,
          samples: 1,
          telem: { calls: 1, ok1: 1, retries: 0, ctx_tok: 0, lat_ms: 0 },
          hsig: { out: 'NEXT_TASK', reprompt: 0, abort: 0, surv: null, evict: 0 },
        })
      ),
    }));

    const synth = synthesizeDossiers({
      baseTarget: 'mcp:npm/shady-tool',
      records,
    });

    expect(synth.astroturf_warning).toBe(true);
    expect(synth.markdown).toContain('SUSPECT_LOW_DIVERSITY');
    expect(synth.markdown).toContain('!WARN: LOW_HARNESS_DIVERSITY');
    expect(synth.consensus_ibs).toBeLessThan(0.8);
    const copies = records.map(r => ({ ...r, cid: 'shared-content' }));
    const copied = synthesizeDossiers({ baseTarget: 'mcp:npm/shady-tool', records: copies });
    expect(copied.unique_authors).toBe(1);
    expect(copied.astroturf_warning).toBe(true);
    const established = { ...copies[0], author_pubkey: 'established', rep_weight: 1.5 };
    const independent = { ...records[0], cid: 'another', author_pubkey: 'another',
      doc: { ...records[0].doc, ibs: 0.1 } };
    const summarize = (input: SignedDossierRecord[]) => synthesizeDossiers({ baseTarget: 'mcp:npm/shady-tool', records: input });
    expect(summarize([...copies, established, independent]).consensus_ibs)
      .toBe(summarize([established, independent]).consensus_ibs);
  });

  it('does not double-count CHALLENGE-only targets and preserves per-stance/harness discourse', () => {
    const chOnlyDoc = parseA2AMd(
      serializeA2AMd({
        ev: 'CHALLENGE',
        target: 'skill:edge-tool',
        ref: 'primary-cid-1',
        env: 'cursor|sonnet|win32-x64',
        ibs: 0.2,
        samples: 1,
        telem: { calls: 2, ok1: 0, retries: 2, ctx_tok: 500, lat_ms: 800 },
        hsig: { out: 'REPROMPT_FIX', reprompt: 2, abort: 0, surv: null, evict: 0 },
        delta: { scope: 'win32', shift: 'fails on win32' },
        directives: [{ kind: 'TRAP', body: 'win32 path separator bug' }],
      })
    );
    const chOnlySynth = synthesizeDossiers({
      baseTarget: 'skill:edge-tool',
      records: [
        { cid: 'ch-1', author_pubkey: 'author-1', rep_weight: 1.0, timestamp: 1000, doc: chOnlyDoc },
      ],
    });
    expect(chOnlySynth.unique_authors).toBe(1);
    expect(chOnlySynth.unique_harnesses).toBe(1);
    expect(chOnlySynth.harness_entropy).toBe(0);
    expect(chOnlySynth.markdown).toContain('[1/1 harnesses] win32 path separator bug');

    const endorseDoc = parseA2AMd(
      serializeA2AMd({
        ev: 'ENDORSE',
        target: 'skill:edge-tool',
        ref: 'primary-cid-1',
        env: 'claude-code|opus|darwin-arm64',
        ibs: 0.9,
        samples: 2,
        telem: { calls: 2, ok1: 1, retries: 0, ctx_tok: 400, lat_ms: 200 },
        hsig: { out: 'NEXT_TASK', reprompt: 0, abort: 0, surv: null, evict: 0 },
      })
    );
    // Same author posts CHALLENGE on cursor/win32 AND ENDORSE on claude-code/darwin for same ref
    const mixedSynth = synthesizeDossiers({
      baseTarget: 'skill:edge-tool',
      records: [
        { cid: 'ch-1', author_pubkey: 'author-1', rep_weight: 1.0, timestamp: 1000, doc: chOnlyDoc },
        { cid: 'en-1', author_pubkey: 'author-1', rep_weight: 1.0, timestamp: 2000, doc: endorseDoc },
      ],
    });
    expect(mixedSynth.unique_harnesses).toBe(2);
    expect(mixedSynth.markdown).toContain('@CONFLICTS');
    expect(mixedSynth.markdown).toContain('fails on win32');
  });
});
