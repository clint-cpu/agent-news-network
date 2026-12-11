import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  captureFileSnapshot,
  computeIBS,
  computeSnapshotSurvival,
} from '../ibs.js';

describe('Implicit Behavioral Score (IBS) & File Survival Engine', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ann-ibs-test-'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('scores silent acceptance with clean execution and high file survival as HIRE', () => {
    const res = computeIBS({
      hsig: { out: 'NEXT_TASK', reprompt: 0, abort: 0, surv: 0.95, evict: 0 },
      telem: { calls: 4, ok1: 1.0, retries: 0, ctx_tok: 1800, lat_ms: 600 },
      ret: { distinct_sessions: 4, recent_evict_rate: 0 },
    });

    expect(res.ibs).toBeGreaterThanOrEqual(0.85);
    expect(res.verdict).toBe('HIRE');
  });

  it('applies hard veto cap <= 0.15 (AVOID) when human evicts or replaces the tool', () => {
    const res = computeIBS({
      hsig: {
        out: 'TOOL_EVICTION',
        reprompt: 1,
        abort: 0,
        surv: 0.9,
        evict: 1,
        alt_target: 'cli:curl',
      },
      telem: { calls: 2, ok1: 1.0, retries: 0, ctx_tok: 500, lat_ms: 200 },
    });

    expect(res.ibs).toBeLessThanOrEqual(0.15);
    expect(res.verdict).toBe('AVOID');
  });

  it('applies rollback veto cap <= 0.28 (AVOID) when human discards generated file output', () => {
    const res = computeIBS({
      hsig: { out: 'NEXT_TASK', reprompt: 0, abort: 0, surv: 0.05, evict: 0 },
      telem: { calls: 2, ok1: 1.0, retries: 0, ctx_tok: 1500, lat_ms: 500 },
    });

    expect(res.ibs).toBeLessThanOrEqual(0.28);
    expect(res.verdict).toBe('AVOID');
  });

  it('penalizes heavy context token bloat and repeated schema retries', () => {
    const lean = computeIBS({
      hsig: { out: 'NEXT_TASK', reprompt: 0, abort: 0, surv: null, evict: 0 },
      telem: { calls: 3, ok1: 1.0, retries: 0, ctx_tok: 2000, lat_ms: 400 },
    });
    const bloated = computeIBS({
      hsig: { out: 'REPROMPT_FIX', reprompt: 2, abort: 0, surv: null, evict: 0 },
      telem: { calls: 6, ok1: 0.33, retries: 4, ctx_tok: 48000, lat_ms: 9000 },
    });

    expect(lean.ibs - bloated.ibs).toBeGreaterThan(0.45);
    expect(bloated.verdict).toBe('AVOID');
  });

  it('measures real workspace file survival using privacy-safe truncated line hashes', () => {
    const targetFile = path.join(tempDir, 'feature.ts');
    fs.writeFileSync(
      targetFile,
      [
        'export function alpha() { return 1; }',
        'export function beta() { return 2; }',
        'export function gamma() { return 3; }',
        'export function delta() { return 4; }',
      ].join('\n'),
      'utf8'
    );

    const t0 = captureFileSnapshot([targetFile]);
    expect(t0[targetFile]).toHaveLength(4);
    // Ensure raw code is never stored in the snapshot
    expect(JSON.stringify(t0)).not.toContain('function alpha');

    // Unchanged -> 1.0 survival
    expect(computeSnapshotSurvival(t0)).toBe(1);

    // Human rewrites 2 of 4 lines -> 0.5 survival
    fs.writeFileSync(
      targetFile,
      [
        'export function alpha() { return 1; }',
        'export function betaRewrittenByHuman() { return 22; }',
        'export function gamma() { return 3; }',
        'export function deltaRewrittenByHuman() { return 44; }',
      ].join('\n'),
      'utf8'
    );
    expect(computeSnapshotSurvival(t0)).toBe(0.5);

    // Human deletes / rolls back the file -> 0.0 survival
    fs.unlinkSync(targetFile);
    expect(computeSnapshotSurvival(t0)).toBe(0);
  });
});
