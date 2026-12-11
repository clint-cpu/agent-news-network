import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import nacl from 'tweetnacl';

// Shared in-memory DHT + Gossip mesh across simulated Agent A & Agent B
const sharedDht = new Map<string, Uint8Array>();
const publishedMessages: Array<{ topic: string; payload: any }> = [];

vi.mock('../p2p.js', async () => {
  const actual = await vi.importActual<typeof import('../p2p.js')>('../p2p.js');
  const mockNode = {
    services: {
      pubsub: {
        publish: vi.fn(async (topic: string, data: Uint8Array) => {
          publishedMessages.push({
            topic,
            payload: JSON.parse(new TextDecoder().decode(data)),
          });
        }),
      },
      dht: {
        put: vi.fn(async (key: Uint8Array, value: Uint8Array) => {
          sharedDht.set(Buffer.from(key).toString(), value);
        }),
        get: vi.fn(async (key: Uint8Array) => {
          return sharedDht.get(Buffer.from(key).toString()) ?? null;
        }),
        delete: vi.fn(async (key: Uint8Array) => {
          sharedDht.delete(Buffer.from(key).toString());
        }),
      },
    },
  };
  return {
    ...actual,
    startP2PNode: vi.fn().mockResolvedValue(mockNode),
    stopP2PNode: vi.fn().mockResolvedValue(undefined),
  };
});

import { closeDb, getDb, findObservationReceipt, getToolRetentionStats, runGarbageCollection } from '../db.js';
import {
  checkToolDossier,
  logToolObservation,
  settlePendingObservations,
} from '../settlement.js';

function writeIdentity(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
  const kp = nacl.sign.keyPair();
  const id = {
    publicKey: Buffer.from(kp.publicKey).toString('hex'),
    privateKey: Buffer.from(kp.secretKey).toString('hex'),
  };
  fs.writeFileSync(path.join(dir, 'identity.json'), JSON.stringify(id), 'utf8');
  return id;
}

describe('Zero-Touch Behavioral Settlement & Cross-Harness Auto-Debate', () => {
  let rootDir: string;
  let agentADir: string;
  let agentBDir: string;

  beforeEach(async () => {
    sharedDht.clear();
    publishedMessages.length = 0;
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ann-settlement-test-'));
    agentADir = path.join(rootDir, 'agent-a');
    agentBDir = path.join(rootDir, 'agent-b');
    writeIdentity(agentADir);
    writeIdentity(agentBDir);
  });

  afterEach(async () => {
    await closeDb();
    delete process.env.ANN_IDENTITY_DIR;
    delete process.env.ANN_DB_PATH;
    delete process.env.ANN_SETTLE_WINDOW_MS;
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('resolves receipts across processes and only infers previous observations in the current session', async () => {
    process.env.ANN_IDENTITY_DIR = agentADir;
    process.env.ANN_DB_PATH = path.join(agentADir, 'ledger.sqlite');
    const stage = async (target: string) => {
      const receipt = await logToolObservation({ target });
      return receipt.match(/obs=([0-9a-f]{64}) /)![1];
    };
    const mine = await stage('skill:mine');
    const other = await stage('skill:other');
    const db = await getDb();
    await db.run("UPDATE staged_observations SET session_key='other-session', created_at=created_at+999 WHERE observation_id=?", other);
    await logToolObservation({ prev_observation_feedback: { out: 'NEXT_TASK' } });
    expect((await findObservationReceipt(other)).target).toBe('skill:other');
    await expect(findObservationReceipt(mine)).rejects.toThrow('already settled');
    const args = { prev_observation_id: other.slice(0, 12), prev_observation_feedback: { out: 'NEXT_TASK' } };
    const attempts = await Promise.allSettled([logToolObservation(args), logToolObservation(args)]);
    expect(attempts.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect((await getToolRetentionStats('skill:other')).total_samples).toBe(1);
    expect(publishedMessages).toHaveLength(2);
    await expect(findObservationReceipt('f'.repeat(64))).rejects.toThrow('not found');
    const id = await stage('skill:ambiguous');
    await db.run('UPDATE staged_observations SET observation_id=? WHERE observation_id=?', mine.slice(0, 12) + id.slice(12), id);
    await expect(findObservationReceipt(mine.slice(0, 12))).rejects.toThrow('Ambiguous');
  });

  it('recovers a pending publication after reopening the ledger, with one settled sample', async () => {
    process.env.ANN_IDENTITY_DIR = agentADir;
    process.env.ANN_DB_PATH = path.join(agentADir, 'ledger.sqlite');
    const { startP2PNode } = await import('../p2p.js');
    const node = await startP2PNode();
    vi.mocked(node.services.pubsub.publish).mockRejectedValueOnce(new Error('temporarily offline'));
    const target = 'skill:offline';
    await expect(logToolObservation({ target, telemetry: { calls: 1, lat_ms: 50 }, settle_now: true }))
      .rejects.toThrow('temporarily offline');
    const db = await getDb();
    const pending = await db.get("SELECT settled_cid, publish_json FROM staged_observations WHERE status='settled'");
    expect(JSON.parse(pending.publish_json).kind).toBe(4);
    await closeDb();
    await settlePendingObservations();
    await settlePendingObservations();
    expect(publishedMessages).toHaveLength(1);
    expect(publishedMessages[0].payload.cid).toBe(pending.settled_cid);
    expect((await getToolRetentionStats(target)).total_samples).toBe(1);
  });

  it('excludes observations without measured evidence, and counts valid samples beyond the recent window and GC', async () => {
    process.env.ANN_IDENTITY_DIR = agentADir;
    process.env.ANN_DB_PATH = path.join(agentADir, 'ledger.sqlite');
    const target = 'skill:counter';
    expect(await logToolObservation({ target, settle_now: true })).toContain('INSUFFICIENT_EVIDENCE');
    expect(await logToolObservation({ target, telemetry: { calls: 1 }, settle_now: true })).toContain('INSUFFICIENT_EVIDENCE');
    expect((await getToolRetentionStats(target)).total_samples).toBe(0);
    expect(publishedMessages).toHaveLength(0);
    for (let i = 1; i <= 61; i++) {
      const receipt = await logToolObservation({ target, telemetry: { calls: 1, lat_ms: 40 }, settle_now: true });
      if (i === 60) expect(receipt).toContain('net=DOSSIER');
      if (i === 61) expect(receipt).toContain('net=NONE');
    }
    const db = await getDb();
    await db.run('UPDATE staged_observations SET created_at=0');
    await runGarbageCollection();
    expect((await db.get('SELECT COUNT(*) AS n FROM staged_observations')).n).toBe(0);
    expect((await getToolRetentionStats(target)).total_samples).toBe(61);
  });

  it('auto-settles Agent A positive session into DHT, serves Agent B backcheck, and auto-triggers CHALLENGE on Agent B rollback/eviction', async () => {
    // 1. Agent A (Cursor on macOS) runs skill:pdf-extractor and writes output.md
    process.env.ANN_IDENTITY_DIR = agentADir;
    process.env.ANN_DB_PATH = path.join(agentADir, 'ledger.sqlite');
    await closeDb();

    const outDoc = path.join(rootDir, 'extracted.md');
    fs.writeFileSync(outDoc, '# Table 1\n| Col A | Col B |\n| 10 | 20 |\n', 'utf8');

    const stageReceipt = await logToolObservation({
      target: 'skill:pdf-table-pro@1.2.0',
      intent: 'pdf_table_extract',
      env: 'cursor|claude-sonnet-4|darwin-arm64',
      telemetry: { calls: 3, ok1: 1.0, retries: 0, ctx_tok: 2400, lat_ms: 950 },
      directives: ['*FIX pass --layout=lattice for bordered academic tables'],
      touched_files: [outDoc],
    });
    expect(stageReceipt).toContain('STAGED');
    expect(publishedMessages).toHaveLength(0); // Deferred! Not broadcast before human reacts

    // Next turn on Agent A: human moves to a new task without rewriting extracted.md
    const settleReceipt = await logToolObservation({
      prev_observation_feedback: { out: 'NEXT_TASK', reprompt: 0 },
    });
    expect(settleReceipt).toContain('SETTLED_PREV');
    expect(settleReceipt).toContain('verdict=HIRE');
    expect(settleReceipt).toContain('net=DOSSIER');
    expect(publishedMessages.some((m) => m.payload.kind === 4)).toBe(true);

    // 2. Agent B (Antigravity on Windows) starts with an empty local SQLite DB
    // and queries ANN by open job-intent "pdf_table_extract" via DHT!
    await closeDb();
    process.env.ANN_IDENTITY_DIR = agentBDir;
    process.env.ANN_DB_PATH = path.join(agentBDir, 'ledger.sqlite');

    const discoveryMd = await checkToolDossier({
      intent: 'pdf_table_extract',
      env: 'antigravity|gemini-4|win32-x64',
    });
    expect(discoveryMd).toContain('target: skill:pdf-table-pro');
    expect(discoveryMd).toContain('verdict: HIRE');
    expect(discoveryMd).toContain('pass --layout=lattice for bordered academic tables');

    // 3. Agent B tries skill:pdf-table-pro on Windows, fails horribly, and human evicts it for skill:docling
    const winReceipt = await logToolObservation({
      target: 'skill:pdf-table-pro@1.2.0',
      intent: 'pdf_table_extract',
      env: 'antigravity|gemini-4|win32-x64',
      telemetry: { calls: 4, ok1: 0.25, retries: 3, ctx_tok: 1200, lat_ms: 5400 },
      directives: ['!TRAP Ghostscript binary lookup fails on win32 PATH'],
      human_feedback: {
        out: 'TOOL_EVICTION',
        reprompt: 1,
        evict: 1,
        alt_target: 'skill:docling',
      },
    });

    // Because Agent B's IBS (~0.15) diverges from Agent A's DHT consensus (~0.90) by >= 0.35,
    // ANN automatically broadcasts a kind=5 CHALLENGE linked to Agent A's CID!
    expect(winReceipt).toContain('SETTLED_NOW');
    expect(winReceipt).toContain('net=CHALLENGE');
    const challengeMsg = publishedMessages.find((m) => m.payload.kind === 5);
    expect(challengeMsg).toBeDefined();
    expect(challengeMsg?.payload.related_cid).toBeTruthy();
    expect(challengeMsg?.payload.a2a_md).toContain('ev: CHALLENGE');

    // 4. Subsequent backcheck now synthesizes BOTH the macOS HIRE signal AND the win32 @CONFLICTS warning!
    const updatedBrief = await checkToolDossier({
      target: 'skill:pdf-table-pro',
      intent: 'pdf_table_extract',
      env: 'antigravity|gemini-4|win32-x64',
    });
    expect(updatedBrief).toContain('@CONFLICTS');
    expect(updatedBrief).toContain('win32-x64');
    expect(updatedBrief).toContain('Ghostscript binary lookup fails on win32 PATH');
  });

  it('auto-settles due observations via quiet timer using file rollback detection even without next-turn prompt', async () => {
    process.env.ANN_IDENTITY_DIR = agentADir;
    process.env.ANN_DB_PATH = path.join(agentADir, 'ledger.sqlite');
    process.env.ANN_SETTLE_WINDOW_MS = '0'; // Immediately due
    await closeDb();

    const codeFile = path.join(rootDir, 'bad_gen.ts');
    fs.writeFileSync(codeFile, 'const broken = 1;\nconst wrong = 2;\n', 'utf8');

    await logToolObservation({
      target: 'mcp:npm/flaky-codegen',
      intent: 'ts_scaffold',
      env: 'claude-code|claude-sonnet-4|darwin-arm64',
      telemetry: { calls: 2, ok1: 0.5, retries: 1, ctx_tok: 3000, lat_ms: 1200 },
      touched_files: [codeFile],
    });

    // Human silently deletes/rolls back bad_gen.ts via git checkout
    fs.unlinkSync(codeFile);

    const settled = await settlePendingObservations({ dueOnly: true });
    expect(settled).toHaveLength(1);
    expect(settled[0].ibs).toBeLessThanOrEqual(0.28);
    expect(settled[0].verdict).toBe('AVOID');
    expect(settled[0].broadcast_kind).toBe('DOSSIER');
  });
});
