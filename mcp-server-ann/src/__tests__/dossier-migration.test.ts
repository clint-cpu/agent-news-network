import { afterEach, beforeEach, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sqlite3 from 'sqlite3';
import { open } from 'sqlite';
import nacl from 'tweetnacl';
import { serializeA2AMd } from '../a2a-md.js';
import { computeDossierCid, verifyToolDossierEnvelope } from '../p2p.js';
import { closeDb, dossierEventId, getDb, getToolDossierEnvelopesByTarget,
  insertToolDossier, pruneExternalDossierCache, runGarbageCollection } from '../db.js';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ann-migration-'));
  process.env.ANN_DB_PATH = path.join(dir, 'old.sqlite');
});
afterEach(async () => {
  await closeDb();
  delete process.env.ANN_DB_PATH;
  fs.rmSync(dir, { recursive: true, force: true });
});

function signedRow() {
  const keys = nacl.sign.keyPair();
  const target = 'skill:fixture';
  const a2a_md = serializeA2AMd({ target, env: 'cursor|model|linux', ibs: 0.8, samples: 1,
    telem: { calls: 1, ok1: 1, retries: 0, ctx_tok: 1, lat_ms: 1 },
    hsig: { out: 'NEXT_TASK', reprompt: 0, abort: 0, surv: null, evict: 0 } });
  const cid = computeDossierCid({ a2a_md, kind: 4 });
  const row = { cid, kind: 4 as const, ev: 'DOSSIER', target, base_target: target,
    env: 'cursor|model|linux', harness: 'cursor', verdict: 'HIRE', ibs: 0.8, samples: 1,
    intents: ['fixture'], a2a_md, related_cid: null, author_pubkey: Buffer.from(keys.publicKey).toString('hex'),
    signature: '', rep_weight: 1, timestamp: Date.now(), expires_at: Date.now() + 60_000 };
  row.signature = Buffer.from(nacl.sign.detached(Buffer.from(dossierEventId(row), 'hex'), keys.secretKey)).toString('hex');
  return row;
}

it('rolls back an incomplete migration and preserves both signers after restart, pruning and GC', async () => {
  const original = signedRow();
  const second = signedRow();
  const legacy = await open({ filename: process.env.ANN_DB_PATH!, driver: sqlite3.Database });
  const { intents, ...fields } = original;
  const legacyRow = { ...fields, intents_json: JSON.stringify(intents) };
  const names = Object.keys(legacyRow);
  await legacy.exec(`CREATE TABLE tool_dossiers (${names.join(',')}, PRIMARY KEY(cid))`);
  await legacy.run(`INSERT INTO tool_dossiers VALUES (${names.map(() => '?')})`, Object.values(legacyRow));
  await legacy.run('UPDATE tool_dossiers SET signature=NULL');
  await legacy.close();
  await expect(getDb()).rejects.toThrow();
  const repair = await open({ filename: process.env.ANN_DB_PATH!, driver: sqlite3.Database });
  expect(await repair.get("SELECT type FROM sqlite_master WHERE name='tool_dossiers'")).toEqual({ type: 'table' });
  expect(await repair.get("SELECT type FROM sqlite_master WHERE name='dossier_events'")).toBeUndefined();
  await repair.run('UPDATE tool_dossiers SET signature=?', original.signature);
  await repair.close();

  await insertToolDossier(second);
  await insertToolDossier(second);
  await closeDb();
  const envelopes = await getToolDossierEnvelopesByTarget(original.target);
  expect(envelopes.map(e => e.id).sort()).toEqual([original, second].map(dossierEventId).sort());
  for (const envelope of envelopes) expect((await verifyToolDossierEnvelope(envelope)).valid).toBe(true);
  const db = await getDb();
  expect((await db.get('SELECT COUNT(*) AS n FROM dossier_bodies')).n).toBe(1);
  // Verify author and timestamp+event_id indexes exist (M1 & M3)
  const indexes = (await db.all("SELECT name FROM sqlite_master WHERE type='index'")).map((r: any) => r.name);
  expect(indexes).toContain('dossier_events_author');
  expect(indexes).toContain('dossier_events_ts_id');
  await pruneExternalDossierCache(original.author_pubkey, 0);
  expect((await getToolDossierEnvelopesByTarget(original.target)).map(e => e.sig)).toEqual([original.signature]);
  await db.run('UPDATE dossier_events SET expires_at=0');
  await runGarbageCollection();
  expect((await db.get('SELECT COUNT(*) AS n FROM dossier_bodies')).n).toBe(0);
});

it('rejects non-finite expires_at and clamps forged oversized expires_at to 30 days', async () => {
  const row = signedRow();
  const baseEnv = {
    id: dossierEventId(row),
    sig: row.signature,
    cid: row.cid,
    kind: row.kind,
    a2a_md: row.a2a_md,
    related_cid: row.related_cid,
    author_pubkey: row.author_pubkey,
    timestamp: row.timestamp,
    expires_at: Number.NaN,
  };
  expect((await verifyToolDossierEnvelope(baseEnv)).valid).toBe(false);
  expect((await verifyToolDossierEnvelope({ ...baseEnv, expires_at: Number.POSITIVE_INFINITY })).valid).toBe(false);
  expect((await verifyToolDossierEnvelope({ ...baseEnv, expires_at: row.timestamp - 10 })).valid).toBe(false);

  const forgedFarFuture = row.timestamp + 1000 * 60 * 60 * 24 * 3650; // 10 years
  const checked = await verifyToolDossierEnvelope({ ...baseEnv, expires_at: forgedFarFuture });
  expect(checked.valid).toBe(true);
  expect(checked.effectiveExpiresAt).toBe(row.timestamp + 30 * 24 * 60 * 60 * 1000);
});
