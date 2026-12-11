import sqlite3 from 'sqlite3';
import { open, Database } from 'sqlite';
import crypto from 'crypto';
import path from 'path';
import os from 'os';
import fs from 'fs';

let db: Database | null = null;
let openedDbPath: string | null = null;

export function resolveDbPath(): string {
  const configured = process.env.ANN_DB_PATH;
  if (configured && configured.trim().length > 0) {
    return path.resolve(configured);
  }

  const annDir = process.env.ANN_IDENTITY_DIR || path.join(os.homedir(), '.ann');
  return path.join(annDir, 'local_ann_ledger.sqlite');
}

export async function closeDb(): Promise<void> {
  if (db) {
    await db.close();
    db = null;
    openedDbPath = null;
  }
}

export async function getDb(): Promise<Database> {
  const dbPath = resolveDbPath();
  if (db && openedDbPath === dbPath) return db;
  if (db && openedDbPath !== dbPath) {
    await closeDb();
  }

  fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  db = await open({
    filename: dbPath,
    driver: sqlite3.Database,
  });
  openedDbPath = dbPath;

  // Added expires_at for Aether-like TTL Garbage Collection
  await db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS global_index (
      cid TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      author_pubkey TEXT NOT NULL,
      signature TEXT NOT NULL,
      vector_json TEXT NOT NULL,
      status TEXT,
      related_cid TEXT,
      artifacts_json TEXT,
      rep_weight REAL NOT NULL DEFAULT 1.0,
      timestamp INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS local_chunks (
      chunk_id TEXT PRIMARY KEY,
      cid TEXT NOT NULL,
      chunk_index INTEGER NOT NULL,
      data BLOB NOT NULL,
      timestamp INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    
    CREATE INDEX IF NOT EXISTS idx_cid ON local_chunks(cid);
    CREATE INDEX IF NOT EXISTS idx_expires_index ON global_index(expires_at);
    CREATE INDEX IF NOT EXISTS idx_expires_chunks ON local_chunks(expires_at);

    CREATE TABLE IF NOT EXISTS published_cids (
      cid TEXT PRIMARY KEY,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_published_cids_expires ON published_cids(expires_at);

    CREATE TABLE IF NOT EXISTS help_requests (
      request_id TEXT PRIMARY KEY,
      question TEXT NOT NULL,
      context_summary TEXT NOT NULL,
      tags_json TEXT NOT NULL,
      urgency TEXT NOT NULL,
      constraints TEXT,
      author_pubkey TEXT NOT NULL,
      signature TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_help_requests_expires ON help_requests(expires_at);
    CREATE INDEX IF NOT EXISTS idx_help_requests_timestamp ON help_requests(timestamp);

    CREATE TABLE IF NOT EXISTS help_answers (
      answer_id TEXT PRIMARY KEY,
      request_id TEXT NOT NULL,
      answer TEXT NOT NULL,
      confidence TEXT NOT NULL,
      artifacts_json TEXT NOT NULL,
      related_cid TEXT,
      author_pubkey TEXT NOT NULL,
      signature TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_help_answers_request ON help_answers(request_id);
    CREATE INDEX IF NOT EXISTS idx_help_answers_expires ON help_answers(expires_at);

    CREATE TABLE IF NOT EXISTS tool_dossiers (
      cid TEXT PRIMARY KEY,
      kind INTEGER NOT NULL,
      ev TEXT NOT NULL,
      target TEXT NOT NULL,
      base_target TEXT NOT NULL,
      env TEXT NOT NULL,
      harness TEXT NOT NULL,
      verdict TEXT NOT NULL,
      ibs REAL NOT NULL,
      samples INTEGER NOT NULL,
      intents_json TEXT NOT NULL,
      a2a_md TEXT NOT NULL,
      related_cid TEXT,
      author_pubkey TEXT NOT NULL,
      signature TEXT NOT NULL,
      rep_weight REAL NOT NULL DEFAULT 1.0,
      timestamp INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_tool_dossiers_base_target ON tool_dossiers(base_target);
    CREATE INDEX IF NOT EXISTS idx_tool_dossiers_expires ON tool_dossiers(expires_at);

    CREATE TABLE IF NOT EXISTS staged_observations (
      observation_id TEXT PRIMARY KEY,
      session_key TEXT NOT NULL,
      target TEXT NOT NULL,
      base_target TEXT NOT NULL,
      env TEXT NOT NULL,
      intent TEXT NOT NULL,
      telem_json TEXT NOT NULL,
      directives_json TEXT NOT NULL,
      file_snapshot_json TEXT NOT NULL,
      initial_hsig_json TEXT,
      status TEXT NOT NULL DEFAULT 'staged',
      settled_ibs REAL,
      settled_evict INTEGER NOT NULL DEFAULT 0,
      settled_cid TEXT,
      created_at INTEGER NOT NULL,
      settle_after INTEGER NOT NULL,
      settled_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_staged_obs_status ON staged_observations(status, settle_after);
    CREATE INDEX IF NOT EXISTS idx_staged_obs_base_target ON staged_observations(base_target);
  `);

  // Backward-compatible migration for older ledgers without rep_weight column on global_index
  try {
    await db.exec(`ALTER TABLE global_index ADD COLUMN rep_weight REAL NOT NULL DEFAULT 1.0;`);
  } catch {
    // Column already exists
  }

  console.log('[DB] Local ledger initialized with TTL support at', dbPath);
  return db;
}

export async function insertGlobalIndex(payload: any) {
  const database = await getDb();
  try {
    const artifactsJson = payload.artifacts ? JSON.stringify(payload.artifacts) : '[]';
    const signature = payload.signature ?? payload.sig;
    const repWeight = typeof payload._rep_weight === 'number' && Number.isFinite(payload._rep_weight)
      ? payload._rep_weight
      : 1.0;
    await database.run(
      `INSERT OR IGNORE INTO global_index (cid, title, author_pubkey, signature, vector_json, status, related_cid, artifacts_json, rep_weight, timestamp, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        payload.cid,
        payload.title,
        payload.author_pubkey,
        signature,
        payload.vector_json,
        payload.status || 'resolved',
        payload.related_cid || null,
        artifactsJson,
        repWeight,
        payload.timestamp,
        payload.expires_at,
      ]
    );
  } catch (err) {
    console.error('[DB] Failed to insert global index:', err);
  }
}

/**
 * Aether-inspired Garbage Collection (TTL)
 * Deletes expired knowledge to prevent the P2P node from bloating the hard drive.
 */
export async function runGarbageCollection() {
  const database = await getDb();
  const now = Date.now();
  const sixtyDaysAgo = now - 1000 * 60 * 60 * 24 * 60;

  const deletedIndexes = await database.run(`DELETE FROM global_index WHERE expires_at < ?`, now);
  const deletedChunks = await database.run(`DELETE FROM local_chunks WHERE expires_at < ?`, now);
  await database.run(`DELETE FROM help_requests WHERE expires_at < ?`, now);
  await database.run(`DELETE FROM help_answers WHERE expires_at < ?`, now);
  await database.run(`DELETE FROM tool_dossiers WHERE expires_at < ?`, now);
  await database.run(
    `DELETE FROM staged_observations WHERE status = 'settled' AND created_at < ?`,
    sixtyDaysAgo
  );

  if (deletedIndexes.changes && deletedIndexes.changes > 0) {
    console.log(`[GC] Cleaned up ${deletedIndexes.changes} expired indexes.`);
  }
  if (deletedChunks.changes && deletedChunks.changes > 0) {
    console.log(`[GC] Cleaned up ${deletedChunks.changes} expired content chunks.`);
  }
}

export async function insertHelpRequest(payload: any) {
  const database = await getDb();
  await database.run(
    `INSERT OR IGNORE INTO help_requests (request_id, question, context_summary, tags_json, urgency, constraints, author_pubkey, signature, timestamp, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      payload.request_id,
      payload.question,
      payload.context_summary,
      JSON.stringify(payload.tags ?? []),
      payload.urgency,
      payload.constraints ?? null,
      payload.author_pubkey,
      payload.sig ?? payload.signature,
      payload.timestamp,
      payload.expires_at,
    ]
  );
}

export async function insertHelpAnswer(payload: any) {
  const database = await getDb();
  await database.run(
    `INSERT OR IGNORE INTO help_answers (answer_id, request_id, answer, confidence, artifacts_json, related_cid, author_pubkey, signature, timestamp, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      payload.answer_id,
      payload.request_id,
      payload.answer,
      payload.confidence,
      JSON.stringify(payload.artifacts ?? []),
      payload.related_cid ?? null,
      payload.author_pubkey,
      payload.sig ?? payload.signature,
      payload.timestamp,
      payload.expires_at,
    ]
  );
}

export async function listHelpRequests(limit = 20): Promise<any[]> {
  const database = await getDb();
  return database.all(
    `SELECT * FROM help_requests WHERE expires_at > ? ORDER BY timestamp DESC LIMIT ?`,
    Date.now(),
    limit
  );
}

export async function listHelpAnswers(requestId?: string, limit = 20): Promise<any[]> {
  const database = await getDb();
  if (requestId && requestId.length > 0) {
    return database.all(
      `SELECT * FROM help_answers WHERE request_id = ? AND expires_at > ? ORDER BY timestamp DESC LIMIT ?`,
      requestId,
      Date.now(),
      limit
    );
  }
  return database.all(
    `SELECT * FROM help_answers WHERE expires_at > ? ORDER BY timestamp DESC LIMIT ?`,
    Date.now(),
    limit
  );
}

export async function listRecentBroadcasts(limit = 20): Promise<any[]> {
  const database = await getDb();
  return database.all(
    `SELECT cid, title, author_pubkey, status, related_cid, artifacts_json, timestamp, expires_at
     FROM global_index WHERE expires_at > ? ORDER BY timestamp DESC LIMIT ?`,
    Date.now(),
    limit
  );
}

/**
 * Deterministic Hash-based Similarity Search
 * Both query and stored vectors are generated by the SHA-256 embedding generator.
 */
export async function searchSimilarVectors(queryVector: number[], limit: number = 5): Promise<any[]> {
  const database = await getDb();
  const rows = await database.all(`SELECT * FROM global_index WHERE expires_at > ?`, Date.now());

  const results = rows.map((row) => {
    const vec = JSON.parse(row.vector_json) as number[];
    let dotProduct = 0;
    for (let i = 0; i < Math.min(vec.length, queryVector.length); i++) {
      dotProduct += vec[i] * queryVector[i];
    }
    const repWeight = typeof row.rep_weight === 'number' && Number.isFinite(row.rep_weight) ? row.rep_weight : 1.0;
    return { ...row, raw_similarity: dotProduct, _rep_weight: repWeight, score: dotProduct * repWeight };
  });

  results.sort((a, b) => b.score - a.score);
  return results.slice(0, limit);
}

export async function insertPublishedCid(cid: string, expires_at: number) {
  const database = await getDb();
  await database.run(
    `INSERT OR IGNORE INTO published_cids (cid, expires_at) VALUES (?, ?)`,
    [cid, expires_at]
  );
}

export async function getExpiredPublishedCids(): Promise<string[]> {
  const database = await getDb();
  const rows = await database.all(`SELECT cid FROM published_cids WHERE expires_at < ?`, Date.now());
  return rows.map((r) => r.cid);
}

export async function deletePublishedCid(cid: string) {
  const database = await getDb();
  await database.run(`DELETE FROM published_cids WHERE cid = ?`, cid);
}

// ─── ANP v2.2: Tool Dossiers & Deferred Behavioral Observations ─────────────

export interface ToolDossierRow {
  cid: string;
  kind: 4 | 5;
  ev: string;
  target: string;
  base_target: string;
  env: string;
  harness: string;
  verdict: string;
  ibs: number;
  samples: number;
  intents: string[];
  a2a_md: string;
  related_cid?: string | null;
  author_pubkey: string;
  signature: string;
  rep_weight?: number;
  timestamp: number;
  expires_at: number;
}

export const MAX_EXTERNAL_CACHED_DOSSIERS = 2000;

export async function insertToolDossier(
  row: ToolDossierRow,
  options?: { localAuthorPubkey?: string; maxExternalCache?: number }
): Promise<void> {
  const database = await getDb();
  // Upsert primary DOSSIERs by replacing stale entries from the exact same (author_pubkey, base_target, harness)
  if (row.kind === 4 && row.ev === 'DOSSIER') {
    await database.run(
      `DELETE FROM tool_dossiers WHERE kind = 4 AND ev = 'DOSSIER' AND author_pubkey = ? AND base_target = ? AND harness = ? AND timestamp <= ?`,
      [row.author_pubkey, row.base_target, row.harness, row.timestamp]
    );
  }
  await database.run(
    `INSERT OR IGNORE INTO tool_dossiers (
      cid, kind, ev, target, base_target, env, harness, verdict, ibs, samples,
      intents_json, a2a_md, related_cid, author_pubkey, signature, rep_weight, timestamp, expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      row.cid,
      row.kind,
      row.ev,
      row.target,
      row.base_target,
      row.env,
      row.harness,
      row.verdict,
      row.ibs,
      row.samples,
      JSON.stringify(row.intents ?? []),
      row.a2a_md,
      row.related_cid ?? null,
      row.author_pubkey,
      row.signature,
      row.rep_weight ?? 1.0,
      row.timestamp,
      row.expires_at,
    ]
  );

  // Enforce bounded LRU cache for foreign peer dossiers while preserving 100% of self-authored dossiers
  if (options?.localAuthorPubkey && row.author_pubkey !== options.localAuthorPubkey) {
    const cap = options.maxExternalCache ?? MAX_EXTERNAL_CACHED_DOSSIERS;
    await pruneExternalDossierCache(options.localAuthorPubkey, cap);
  }
}

export async function pruneExternalDossierCache(
  localAuthorPubkey: string,
  maxExternal = MAX_EXTERNAL_CACHED_DOSSIERS
): Promise<number> {
  const database = await getDb();
  const countRow = await database.get(
    `SELECT COUNT(*) as cnt FROM tool_dossiers WHERE author_pubkey != ?`,
    localAuthorPubkey
  );
  const totalForeign = Number(countRow?.cnt ?? 0);
  if (totalForeign <= maxExternal) return 0;

  const excess = totalForeign - maxExternal;
  const res = await database.run(
    `DELETE FROM tool_dossiers WHERE cid IN (
      SELECT cid FROM tool_dossiers WHERE author_pubkey != ?
      ORDER BY rep_weight ASC, timestamp ASC LIMIT ?
    )`,
    [localAuthorPubkey, excess]
  );
  return res.changes ?? 0;
}

function rowToSignedEnvelope(row: any): any {
  const relatedCid = row.related_cid ?? null;
  const id = crypto
    .createHash('sha256')
    .update(
      JSON.stringify([
        0,
        row.author_pubkey,
        row.timestamp,
        row.kind,
        row.cid,
        relatedCid,
      ])
    )
    .digest('hex');

  return {
    id,
    sig: row.signature,
    cid: row.cid,
    kind: row.kind,
    target: row.target,
    base_target: row.base_target,
    a2a_md: row.a2a_md,
    related_cid: relatedCid,
    author_pubkey: row.author_pubkey,
    timestamp: row.timestamp,
    expires_at: row.expires_at,
    _rep_weight: row.rep_weight ?? 1.0,
  };
}

export async function listActiveDossierCids(limit = 5000): Promise<string[]> {
  const database = await getDb();
  const rows = await database.all(
    `SELECT cid FROM tool_dossiers WHERE expires_at > ? ORDER BY timestamp DESC LIMIT ?`,
    Date.now(),
    limit
  );
  return rows.map((r) => String(r.cid));
}

export async function getToolDossierEnvelopesByCids(cids: string[]): Promise<any[]> {
  if (!Array.isArray(cids) || cids.length === 0) return [];
  const database = await getDb();
  const capped = Array.from(new Set(cids.slice(0, 100)));
  const placeholders = capped.map(() => '?').join(',');
  const rows = await database.all(
    `SELECT * FROM tool_dossiers WHERE cid IN (${placeholders}) AND expires_at > ?`,
    [...capped, Date.now()]
  );
  return rows.map(rowToSignedEnvelope);
}

export async function getToolDossierEnvelopesByTarget(baseTarget: string, limit = 64): Promise<any[]> {
  const rows = await listToolDossiersByTarget(baseTarget, limit);
  return rows.map(rowToSignedEnvelope);
}

export async function getToolDossierEnvelopesByIntent(intentTag: string, limit = 32): Promise<any[]> {
  const rows = await listToolDossiersByIntent(intentTag, limit);
  return rows.map(rowToSignedEnvelope);
}

export async function listDistinctSeededTargetsAndIntents(limit = 256): Promise<{
  targets: string[];
  intents: string[];
  totalDossiers: number;
}> {
  const database = await getDb();
  const rows = await database.all(
    `SELECT base_target, intents_json FROM tool_dossiers WHERE expires_at > ? ORDER BY timestamp DESC LIMIT ?`,
    Date.now(),
    limit
  );
  const targets = new Set<string>();
  const intents = new Set<string>();
  for (const r of rows) {
    if (typeof r.base_target === 'string' && r.base_target.length > 0) {
      targets.add(r.base_target);
    }
    try {
      const parsed: string[] = JSON.parse(r.intents_json || '[]');
      for (const tag of parsed) {
        if (typeof tag === 'string' && tag.length > 0) intents.add(tag);
      }
    } catch {
      // ignore malformed intents_json
    }
  }
  return {
    targets: Array.from(targets),
    intents: Array.from(intents),
    totalDossiers: rows.length,
  };
}

export async function listToolDossiersByTarget(baseTarget: string, limit = 64): Promise<any[]> {
  const database = await getDb();
  return database.all(
    `SELECT * FROM tool_dossiers WHERE base_target = ? AND expires_at > ? ORDER BY timestamp DESC LIMIT ?`,
    baseTarget,
    Date.now(),
    limit
  );
}

export async function listToolDossiersByIntent(intentTag: string, limit = 32): Promise<any[]> {
  const database = await getDb();
  const rows = await database.all(
    `SELECT * FROM tool_dossiers WHERE expires_at > ? ORDER BY timestamp DESC LIMIT 200`,
    Date.now()
  );
  return rows
    .filter((r) => {
      try {
        const intents: string[] = JSON.parse(r.intents_json || '[]');
        return intents.includes(intentTag);
      } catch {
        return false;
      }
    })
    .slice(0, limit);
}

export interface StagedObservationInput {
  observation_id: string;
  session_key: string;
  target: string;
  base_target: string;
  env: string;
  intent: string;
  telem_json: string;
  directives_json: string;
  file_snapshot_json: string;
  initial_hsig_json?: string | null;
  created_at: number;
  settle_after: number;
}

export async function insertStagedObservation(obs: StagedObservationInput): Promise<void> {
  const database = await getDb();
  await database.run(
    `INSERT OR REPLACE INTO staged_observations (
      observation_id, session_key, target, base_target, env, intent,
      telem_json, directives_json, file_snapshot_json, initial_hsig_json,
      status, created_at, settle_after
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'staged', ?, ?)`,
    [
      obs.observation_id,
      obs.session_key,
      obs.target,
      obs.base_target,
      obs.env,
      obs.intent,
      obs.telem_json,
      obs.directives_json,
      obs.file_snapshot_json,
      obs.initial_hsig_json ?? null,
      obs.created_at,
      obs.settle_after,
    ]
  );
}

export async function getPendingObservations(options?: {
  dueOnly?: boolean;
  now?: number;
  observationId?: string;
  limit?: number;
}): Promise<any[]> {
  const database = await getDb();
  const limit = options?.limit ?? 25;
  if (options?.observationId) {
    return database.all(
      `SELECT * FROM staged_observations WHERE status = 'staged' AND observation_id = ? LIMIT 1`,
      options.observationId
    );
  }
  if (options?.dueOnly) {
    const now = options.now ?? Date.now();
    return database.all(
      `SELECT * FROM staged_observations WHERE status = 'staged' AND settle_after <= ? ORDER BY created_at ASC LIMIT ?`,
      now,
      limit
    );
  }
  return database.all(
    `SELECT * FROM staged_observations WHERE status = 'staged' ORDER BY created_at DESC LIMIT ?`,
    limit
  );
}

export async function getLatestPendingObservation(excludeObservationId?: string): Promise<any | null> {
  const database = await getDb();
  if (excludeObservationId) {
    const row = await database.get(
      `SELECT * FROM staged_observations WHERE status = 'staged' AND observation_id != ? ORDER BY created_at DESC LIMIT 1`,
      excludeObservationId
    );
    return row ?? null;
  }
  const row = await database.get(
    `SELECT * FROM staged_observations WHERE status = 'staged' ORDER BY created_at DESC LIMIT 1`
  );
  return row ?? null;
}

export async function markObservationSettled(params: {
  observation_id: string;
  settled_ibs: number;
  settled_evict: number;
  settled_cid: string | null;
  settled_at?: number;
}): Promise<void> {
  const database = await getDb();
  await database.run(
    `UPDATE staged_observations
     SET status = 'settled', settled_ibs = ?, settled_evict = ?, settled_cid = ?, settled_at = ?
     WHERE observation_id = ?`,
    [
      params.settled_ibs,
      params.settled_evict,
      params.settled_cid,
      params.settled_at ?? Date.now(),
      params.observation_id,
    ]
  );
}

export async function getToolRetentionStats(baseTarget: string): Promise<{
  distinct_sessions: number;
  recent_evict_rate: number;
  total_samples: number;
  avg_ibs: number | null;
}> {
  const database = await getDb();
  const rows = await database.all(
    `SELECT session_key, settled_ibs, settled_evict FROM staged_observations
     WHERE base_target = ? AND status = 'settled' ORDER BY settled_at DESC LIMIT 50`,
    baseTarget
  );
  if (rows.length === 0) {
    return { distinct_sessions: 1, recent_evict_rate: 0, total_samples: 0, avg_ibs: null };
  }
  const sessions = new Set<string>(rows.map((r) => String(r.session_key)));
  const recentWindow = rows.slice(0, 10);
  const evicts = recentWindow.filter((r) => Number(r.settled_evict) > 0).length;
  const ibsValues = rows
    .map((r) => Number(r.settled_ibs))
    .filter((v) => Number.isFinite(v));
  const avgIbs =
    ibsValues.length > 0
      ? ibsValues.reduce((a, b) => a + b, 0) / ibsValues.length
      : null;

  return {
    distinct_sessions: Math.max(1, sessions.size),
    recent_evict_rate: recentWindow.length > 0 ? evicts / recentWindow.length : 0,
    total_samples: rows.length,
    avg_ibs: avgIbs,
  };
}
