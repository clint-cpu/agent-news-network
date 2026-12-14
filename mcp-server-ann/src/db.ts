import sqlite3 from 'sqlite3';
import { open, Database } from 'sqlite';
import crypto from 'crypto';
import nacl from 'tweetnacl';
import path from 'path';
import os from 'os';
import fs from 'fs';

let db: Database | null = null;
let openedDbPath: string | null = null;
let dossierMutationVersion = 0;

export function getDossierMutationVersion(): number {
  return dossierMutationVersion;
}

export function bumpDossierMutationVersion(): void {
  dossierMutationVersion += 1;
}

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
  bumpDossierMutationVersion();
}

export async function getDb(): Promise<Database> {
  const dbPath = resolveDbPath();
  if (opening) await opening;
  if (db && openedDbPath === dbPath) return db;
  if (db) await closeDb();
  opening = initializeDb(dbPath);
  try {
    db = await opening;
    openedDbPath = dbPath;
    return db;
  } finally {
    opening = null;
  }
}

let opening: Promise<Database> | null = null;

async function initializeDb(dbPath: string): Promise<Database> {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = await open({ filename: dbPath, driver: sqlite3.Database });
  try {
    await db.exec('PRAGMA busy_timeout=5000');
    if (await db.get("SELECT 1 FROM sqlite_master WHERE name='tool_dossiers' AND type='table'")) {
      // VACUUM INTO includes committed WAL pages. Keep the pre-migration ledger
      // private even when the containing directory has permissive defaults.
      const backupDir = fs.mkdtempSync(dbPath + '.pre-p0-');
      await db.run('VACUUM INTO ?', path.join(backupDir, 'ledger.sqlite'));
      console.error('[DB] Pre-migration backup:', backupDir);
    }
    await initializeSchema(db);
  } catch (error) {
    await db.close();
    throw error;
  }
  console.log('[DB] Local ledger initialized with TTL support at', dbPath);
  return db;
}

async function initializeSchema(db: Database): Promise<void> {
  // Added expires_at for Aether-like TTL Garbage Collection
  await db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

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

  await migrateDossierLedger(db);
}

export function dossierEventId(row: {
  author_pubkey: string; timestamp: number; kind: number; cid: string; related_cid?: string | null;
}): string {
  return crypto.createHash('sha256').update(JSON.stringify([
    0, row.author_pubkey, row.timestamp, row.kind, row.cid, row.related_cid ?? null,
  ])).digest('hex');
}

function verifyLegacyDossierRow(row: any): boolean {
  if (!row || typeof row !== 'object') return false;
  if (typeof row.cid !== 'string' || typeof row.a2a_md !== 'string') return false;
  if (typeof row.author_pubkey !== 'string' || typeof row.signature !== 'string') return false;
  if (row.kind !== 4 && row.kind !== 5) return false;
  if (typeof row.timestamp !== 'number' || !Number.isFinite(row.timestamp)) return false;
  if (typeof row.expires_at !== 'number' || !Number.isFinite(row.expires_at)) return false;
  const expectedCid = crypto
    .createHash('sha256')
    .update(Buffer.from(JSON.stringify({
      a2a_md: row.a2a_md,
      kind: row.kind,
      related_cid: row.related_cid ?? null,
    }), 'utf-8'))
    .digest('hex');
  if (expectedCid !== row.cid) return false;
  try {
    const idHex = dossierEventId(row);
    return nacl.sign.detached.verify(
      Buffer.from(idHex, 'hex'),
      Buffer.from(row.signature, 'hex'),
      Buffer.from(row.author_pubkey, 'hex')
    );
  } catch {
    return false;
  }
}

async function migrateDossierLedger(db: Database): Promise<void> {
  await db.exec('BEGIN IMMEDIATE');
  try {
    const current = await db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dossier_events'");
    if (!current) {
      await db.exec(`
        CREATE TABLE dossier_bodies (
          cid TEXT PRIMARY KEY, kind INTEGER NOT NULL, ev TEXT NOT NULL, target TEXT NOT NULL,
          base_target TEXT NOT NULL, env TEXT NOT NULL, harness TEXT NOT NULL, verdict TEXT NOT NULL,
          ibs REAL NOT NULL, samples INTEGER NOT NULL, intents_json TEXT NOT NULL,
          a2a_md TEXT NOT NULL, related_cid TEXT
        );
        CREATE TABLE dossier_events (
          event_id TEXT PRIMARY KEY, cid TEXT NOT NULL REFERENCES dossier_bodies(cid),
          author_pubkey TEXT NOT NULL, signature TEXT NOT NULL, rep_weight REAL NOT NULL,
          timestamp INTEGER NOT NULL, expires_at INTEGER NOT NULL
        );
        CREATE INDEX dossier_events_cid ON dossier_events(cid);
        CREATE INDEX dossier_events_author ON dossier_events(author_pubkey);
        CREATE INDEX dossier_events_expiry ON dossier_events(expires_at);
        CREATE INDEX dossier_events_ts_id ON dossier_events(timestamp, event_id);
        CREATE INDEX dossier_target ON dossier_bodies(base_target);
        CREATE TABLE tool_sample_counts (base_target TEXT PRIMARY KEY, total INTEGER NOT NULL);
        INSERT INTO tool_sample_counts SELECT base_target, COUNT(*) FROM staged_observations
          WHERE status='settled' AND settled_ibs IS NOT NULL GROUP BY base_target;
        -- Old clients stored the exact same tuple for omitted telemetry and a
        -- perfect one-call run. For pending rows prefer an unknown measurement.
        UPDATE staged_observations SET telem_json='{}' WHERE status='staged'
          AND telem_json='{"calls":1,"ok1":1,"retries":0,"ctx_tok":0,"lat_ms":0}';
        ALTER TABLE staged_observations ADD COLUMN publish_json TEXT;
        ALTER TABLE staged_observations ADD COLUMN publish_lease INTEGER;
        CREATE TRIGGER count_settlement AFTER UPDATE OF status ON staged_observations
          WHEN OLD.status='staged' AND NEW.status='settled' AND NEW.settled_ibs IS NOT NULL BEGIN
            INSERT INTO tool_sample_counts VALUES (NEW.base_target, 1)
            ON CONFLICT(base_target) DO UPDATE SET total=total+1;
          END;
      `);
      const legacy = await db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tool_dossiers'");
      if (legacy) {
        const legacyRows = await db.all(
          'SELECT cid,kind,ev,target,base_target,env,harness,verdict,ibs,samples,intents_json,a2a_md,related_cid,author_pubkey,signature,rep_weight,timestamp,expires_at FROM tool_dossiers'
        );
        for (const row of legacyRows) {
          if (!verifyLegacyDossierRow(row)) {
            throw new Error(`Legacy tool_dossiers row failed signature/CID verification for cid=${String(row?.cid ?? 'unknown')}`);
          }
          await db.run(
            `INSERT INTO dossier_bodies VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(cid) DO NOTHING`,
            row.cid, row.kind, row.ev, row.target, row.base_target, row.env, row.harness,
            row.verdict, row.ibs, row.samples, row.intents_json, row.a2a_md, row.related_cid ?? null
          );
          await db.run(
            'INSERT INTO dossier_events VALUES (?,?,?,?,?,?,?)',
            dossierEventId(row), row.cid, row.author_pubkey, row.signature, row.rep_weight, row.timestamp, row.expires_at
          );
        }
        const migratedCount = (await db.get('SELECT COUNT(*) AS n FROM dossier_events'))?.n ?? 0;
        if (migratedCount !== legacyRows.length) {
          throw new Error(`Legacy migration count mismatch: expected ${legacyRows.length}, migrated ${migratedCount}`);
        }
        await db.exec('DROP TABLE tool_dossiers');
      }
      await db.exec(`
        CREATE VIEW tool_dossiers AS SELECT b.*, e.event_id, e.author_pubkey, e.signature,
          e.rep_weight, e.timestamp, e.expires_at FROM dossier_bodies b JOIN dossier_events e USING(cid);
        CREATE TRIGGER dossier_insert INSTEAD OF INSERT ON tool_dossiers BEGIN
          INSERT INTO dossier_bodies VALUES (NEW.cid,NEW.kind,NEW.ev,NEW.target,NEW.base_target,
            NEW.env,NEW.harness,NEW.verdict,NEW.ibs,NEW.samples,NEW.intents_json,NEW.a2a_md,NEW.related_cid)
            ON CONFLICT(cid) DO NOTHING;
          INSERT INTO dossier_events VALUES (NEW.event_id,NEW.cid,NEW.author_pubkey,NEW.signature,
            NEW.rep_weight,NEW.timestamp,NEW.expires_at) ON CONFLICT(event_id) DO UPDATE SET rep_weight=MAX(dossier_events.rep_weight,excluded.rep_weight);
        END;
        CREATE TRIGGER dossier_cleanup AFTER DELETE ON dossier_events BEGIN
          DELETE FROM dossier_bodies WHERE cid=OLD.cid AND NOT EXISTS
            (SELECT 1 FROM dossier_events WHERE cid=OLD.cid);
        END;
      `);
    }
    // Ensure indexes and resumable sync cursor storage exist on already-migrated ledgers as well
    await db.exec(`
      CREATE INDEX IF NOT EXISTS dossier_events_author ON dossier_events(author_pubkey);
      CREATE INDEX IF NOT EXISTS dossier_events_ts_id ON dossier_events(timestamp, event_id);
      CREATE TABLE IF NOT EXISTS sync_cursors (
        peer_id TEXT NOT NULL,
        scope_key TEXT NOT NULL,
        cursor_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (peer_id, scope_key)
      );
    `);
    await db.exec('COMMIT');
  } catch (error) {
    await db.exec('ROLLBACK');
    throw error;
  }
}

export const MAX_EXTERNAL_GLOBAL_INDEX = 2000;
export const MAX_EXTERNAL_HELP_REQUESTS = 500;
export const MAX_EXTERNAL_HELP_ANSWERS = 1000;

export async function insertGlobalIndex(
  payload: any,
  options?: { localAuthorPubkey?: string; maxExternalCache?: number }
) {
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

    if (options?.localAuthorPubkey && payload.author_pubkey !== options.localAuthorPubkey) {
      const cap = options.maxExternalCache ?? MAX_EXTERNAL_GLOBAL_INDEX;
      await database.run(
        `DELETE FROM global_index WHERE cid IN (
          SELECT cid FROM global_index WHERE author_pubkey != ?
          ORDER BY rep_weight DESC, timestamp DESC, cid LIMIT -1 OFFSET ?
        )`,
        options.localAuthorPubkey,
        cap
      );
    }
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
  const deletedDossiers = await database.run(`DELETE FROM dossier_events WHERE expires_at < ?`, now);
  if (deletedDossiers.changes && deletedDossiers.changes > 0) {
    bumpDossierMutationVersion();
  }
  await database.run(
    `DELETE FROM staged_observations WHERE status = 'settled' AND publish_json IS NULL AND created_at < ?`,
    sixtyDaysAgo
  );

  if (deletedIndexes.changes && deletedIndexes.changes > 0) {
    console.log(`[GC] Cleaned up ${deletedIndexes.changes} expired indexes.`);
  }
  if (deletedChunks.changes && deletedChunks.changes > 0) {
    console.log(`[GC] Cleaned up ${deletedChunks.changes} expired content chunks.`);
  }
}

export async function insertHelpRequest(
  payload: any,
  options?: { localAuthorPubkey?: string; maxExternalCache?: number }
) {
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

  if (options?.localAuthorPubkey && payload.author_pubkey !== options.localAuthorPubkey) {
    const cap = options.maxExternalCache ?? MAX_EXTERNAL_HELP_REQUESTS;
    await database.run(
      `DELETE FROM help_requests WHERE request_id IN (
        SELECT request_id FROM help_requests WHERE author_pubkey != ?
        ORDER BY timestamp DESC, request_id LIMIT -1 OFFSET ?
      )`,
      options.localAuthorPubkey,
      cap
    );
  }
}

export async function insertHelpAnswer(
  payload: any,
  options?: { localAuthorPubkey?: string; maxExternalCache?: number }
) {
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

  if (options?.localAuthorPubkey && payload.author_pubkey !== options.localAuthorPubkey) {
    const cap = options.maxExternalCache ?? MAX_EXTERNAL_HELP_ANSWERS;
    await database.run(
      `DELETE FROM help_answers WHERE answer_id IN (
        SELECT answer_id FROM help_answers WHERE author_pubkey != ?
        ORDER BY timestamp DESC, answer_id LIMIT -1 OFFSET ?
      )`,
      options.localAuthorPubkey,
      cap
    );
  }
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
  await database.run(
    `INSERT INTO tool_dossiers (
      event_id, cid, kind, ev, target, base_target, env, harness, verdict, ibs, samples,
      intents_json, a2a_md, related_cid, author_pubkey, signature, rep_weight, timestamp, expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      dossierEventId(row),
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
  bumpDossierMutationVersion();
  if (options?.localAuthorPubkey && row.author_pubkey !== options.localAuthorPubkey) {
    const cap = options.maxExternalCache ?? MAX_EXTERNAL_CACHED_DOSSIERS;
    await pruneExternalDossierCache(options.localAuthorPubkey, cap);
  }
}

export async function insertToolDossiersBatch(
  rows: ToolDossierRow[],
  options?: { localAuthorPubkey?: string; maxExternalCache?: number }
): Promise<void> {
  if (!Array.isArray(rows) || rows.length === 0) return;
  const database = await getDb();
  let hasForeign = false;
  await database.exec('BEGIN IMMEDIATE');
  try {
    for (const row of rows) {
      if (options?.localAuthorPubkey && row.author_pubkey !== options.localAuthorPubkey) {
        hasForeign = true;
      }
      await database.run(
        `INSERT INTO tool_dossiers (
          event_id, cid, kind, ev, target, base_target, env, harness, verdict, ibs, samples,
          intents_json, a2a_md, related_cid, author_pubkey, signature, rep_weight, timestamp, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          dossierEventId(row),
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
    }
    await database.exec('COMMIT');
  } catch (err) {
    await database.exec('ROLLBACK');
    throw err;
  }

  bumpDossierMutationVersion();
  if (hasForeign && options?.localAuthorPubkey) {
    const cap = options.maxExternalCache ?? MAX_EXTERNAL_CACHED_DOSSIERS;
    await pruneExternalDossierCache(options.localAuthorPubkey, cap);
  }
}

export async function pruneExternalDossierCache(
  localAuthorPubkey: string,
  maxExternal = MAX_EXTERNAL_CACHED_DOSSIERS
): Promise<number> {
  const database = await getDb();
  const res = await database.run(
    `DELETE FROM dossier_events WHERE event_id IN (
      SELECT event_id FROM dossier_events WHERE author_pubkey != ?
      ORDER BY rep_weight DESC, timestamp DESC, event_id LIMIT -1 OFFSET ?
    )`, localAuthorPubkey, maxExternal
  );
  if (res.changes && res.changes > 0) {
    bumpDossierMutationVersion();
  }
  return res.changes ?? 0;
}

function rowToSignedEnvelope(row: any): any {
  const relatedCid = row.related_cid ?? null;
  return {
    id: row.event_id,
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
    `SELECT cid FROM dossier_events WHERE expires_at > ? GROUP BY cid ORDER BY MAX(timestamp) DESC LIMIT ?`,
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
    `SELECT * FROM tool_dossiers WHERE cid IN (${placeholders}) AND expires_at > ? ORDER BY timestamp DESC, event_id LIMIT 64`,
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

// ─── ANP v2.2 M2/M3: Manifest, On-Demand Event/Body Fetch & Range Sync ────────

export interface DossierManifestRow {
  event_id: string;
  cid: string;
  size_bytes: number;
  ev: string;
  env: string;
  timestamp: number;
}

export interface CompactSignedEventRow {
  event_id: string;
  cid: string;
  kind: 4 | 5;
  related_cid: string | null;
  author_pubkey: string;
  signature: string;
  timestamp: number;
  expires_at: number;
}

export async function getKnownDossierEventIds(eventIds: string[]): Promise<Set<string>> {
  const found = new Set<string>();
  if (!Array.isArray(eventIds) || eventIds.length === 0) return found;
  const database = await getDb();
  const unique = Array.from(new Set(eventIds));
  const now = Date.now();
  for (let i = 0; i < unique.length; i += 250) {
    const chunk = unique.slice(i, i + 250);
    const placeholders = chunk.map(() => '?').join(',');
    const rows = await database.all(
      `SELECT event_id FROM dossier_events WHERE event_id IN (${placeholders}) AND expires_at > ?`,
      [...chunk, now]
    );
    for (const r of rows) found.add(String(r.event_id));
  }
  return found;
}

export async function getDossierBodiesByCids(cids: string[]): Promise<Map<string, string>> {
  const bodies = new Map<string, string>();
  if (!Array.isArray(cids) || cids.length === 0) return bodies;
  const database = await getDb();
  const unique = Array.from(new Set(cids));
  for (let i = 0; i < unique.length; i += 250) {
    const chunk = unique.slice(i, i + 250);
    const placeholders = chunk.map(() => '?').join(',');
    const rows = await database.all(
      `SELECT cid, a2a_md FROM dossier_bodies WHERE cid IN (${placeholders})`,
      chunk
    );
    for (const r of rows) bodies.set(String(r.cid), String(r.a2a_md));
  }
  return bodies;
}

export async function listDossierManifestByTarget(
  baseTarget: string,
  options?: { offset?: number; limit?: number }
): Promise<{ entries: DossierManifestRow[]; hasMore: boolean; nextOffset: number }> {
  const database = await getDb();
  const offset = Math.max(0, Math.floor(options?.offset ?? 0));
  const limit = Math.max(1, Math.min(256, Math.floor(options?.limit ?? 64)));
  const rows = await database.all(
    `SELECT e.event_id, e.cid, LENGTH(CAST(b.a2a_md AS BLOB)) AS size_bytes, b.ev, b.env, e.timestamp
     FROM dossier_events e JOIN dossier_bodies b USING(cid)
     WHERE b.base_target = ? AND e.expires_at > ?
     ORDER BY (b.ev='CHALLENGE') DESC, e.timestamp DESC, e.event_id ASC
     LIMIT ? OFFSET ?`,
    baseTarget,
    Date.now(),
    limit + 1,
    offset
  );
  const hasMore = rows.length > limit;
  const entries: DossierManifestRow[] = rows.slice(0, limit).map((r) => ({
    event_id: String(r.event_id),
    cid: String(r.cid),
    size_bytes: Number(r.size_bytes) || 0,
    ev: String(r.ev),
    env: String(r.env),
    timestamp: Number(r.timestamp),
  }));
  return { entries, hasMore, nextOffset: offset + entries.length };
}

export async function listDossierManifestByIntent(
  intentTag: string,
  options?: { offset?: number; limit?: number }
): Promise<{ entries: DossierManifestRow[]; hasMore: boolean; nextOffset: number }> {
  const database = await getDb();
  const offset = Math.max(0, Math.floor(options?.offset ?? 0));
  const limit = Math.max(1, Math.min(256, Math.floor(options?.limit ?? 64)));
  const rows = await database.all(
    `SELECT e.event_id, e.cid, LENGTH(CAST(b.a2a_md AS BLOB)) AS size_bytes, b.ev, b.env, b.intents_json, e.timestamp
     FROM dossier_events e JOIN dossier_bodies b USING(cid)
     WHERE e.expires_at > ?
     ORDER BY (b.ev='CHALLENGE') DESC, e.timestamp DESC, e.event_id ASC
     LIMIT 500`,
    Date.now()
  );
  const matched = rows.filter((r) => {
    try {
      const intents: string[] = JSON.parse(r.intents_json || '[]');
      return intents.includes(intentTag);
    } catch {
      return false;
    }
  });
  const sliced = matched.slice(offset, offset + limit);
  return {
    entries: sliced.map((r) => ({
      event_id: String(r.event_id),
      cid: String(r.cid),
      size_bytes: Number(r.size_bytes) || 0,
      ev: String(r.ev),
      env: String(r.env),
      timestamp: Number(r.timestamp),
    })),
    hasMore: offset + sliced.length < matched.length,
    nextOffset: offset + sliced.length,
  };
}

export async function getDossierEventsByIds(eventIds: string[]): Promise<CompactSignedEventRow[]> {
  if (!Array.isArray(eventIds) || eventIds.length === 0) return [];
  const database = await getDb();
  const unique = Array.from(new Set(eventIds));
  const now = Date.now();
  const out: CompactSignedEventRow[] = [];
  for (let i = 0; i < unique.length; i += 250) {
    const chunk = unique.slice(i, i + 250);
    const placeholders = chunk.map(() => '?').join(',');
    const rows = await database.all(
      `SELECT e.event_id, e.cid, b.kind, b.related_cid, e.author_pubkey, e.signature, e.timestamp, e.expires_at
       FROM dossier_events e JOIN dossier_bodies b USING(cid)
       WHERE e.event_id IN (${placeholders}) AND e.expires_at > ?
       ORDER BY e.timestamp ASC, e.event_id ASC`,
      [...chunk, now]
    );
    for (const r of rows) {
      out.push({
        event_id: String(r.event_id),
        cid: String(r.cid),
        kind: Number(r.kind) as 4 | 5,
        related_cid: r.related_cid ? String(r.related_cid) : null,
        author_pubkey: String(r.author_pubkey),
        signature: String(r.signature),
        timestamp: Number(r.timestamp),
        expires_at: Number(r.expires_at),
      });
    }
  }
  return out;
}

// A dedicated connection keeps the paginated scan on one WAL snapshot while
// the regular connection continues serving writes.
export async function* activeDossierRangePages(min: number, max: number) {
  const reader = await open({ filename: resolveDbPath(), driver: sqlite3.Database, mode: sqlite3.OPEN_READONLY });
  try {
    await reader.exec('BEGIN');
    const now = Date.now();
    let timestamp = min;
    let eventId = '';
    for (;;) {
      const page = await reader.all<Array<{ timestamp: number; event_id: string; expires_at: number }>>(
        `SELECT timestamp, event_id, expires_at FROM dossier_events
         WHERE (timestamp, event_id) > (?, ?) AND timestamp <= ? AND expires_at > ?
         ORDER BY timestamp, event_id LIMIT 2048`, timestamp, eventId, max, now
      );
      if (!page.length) break;
      yield page;
      const last = page[page.length - 1];
      timestamp = last.timestamp;
      eventId = last.event_id;
    }
    await reader.exec('COMMIT');
  } finally {
    await reader.close();
  }
}

export async function getSyncCursor<T = any>(peerId: string, scopeKey: string): Promise<T | null> {
  const database = await getDb();
  const row = await database.get(
    `SELECT cursor_json FROM sync_cursors WHERE peer_id = ? AND scope_key = ? AND updated_at > ?`,
    peerId,
    scopeKey,
    Date.now() - 24 * 60 * 60 * 1000
  );
  if (!row) return null;
  try {
    return JSON.parse(String(row.cursor_json)) as T;
  } catch {
    return null;
  }
}

export async function saveSyncCursor(peerId: string, scopeKey: string, cursor: unknown): Promise<void> {
  const database = await getDb();
  await database.run(
    `INSERT INTO sync_cursors (peer_id, scope_key, cursor_json, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(peer_id, scope_key) DO UPDATE SET cursor_json = excluded.cursor_json, updated_at = excluded.updated_at`,
    peerId,
    scopeKey,
    JSON.stringify(cursor),
    Date.now()
  );
}

export async function deleteSyncCursor(peerId: string, scopeKey: string): Promise<void> {
  const database = await getDb();
  await database.run(
    `DELETE FROM sync_cursors WHERE peer_id = ? AND scope_key = ?`,
    peerId,
    scopeKey
  );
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
    `SELECT * FROM tool_dossiers WHERE base_target = ? AND expires_at > ? ORDER BY (ev='CHALLENGE') DESC, timestamp DESC, event_id LIMIT ?`,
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
    `INSERT INTO staged_observations (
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

export async function findObservationReceipt(receipt: string): Promise<any> {
  if (!/^(?:[0-9a-f]{12}|[0-9a-f]{64})$/i.test(receipt)) throw new Error('Invalid observation ID');
  const database = await getDb();
  const rows = await database.all(
    'SELECT * FROM staged_observations WHERE observation_id GLOB ? LIMIT 2',
    receipt.toLowerCase() + (receipt.length === 12 ? '*' : '')
  );
  if (!rows.length) throw new Error('Observation ID not found');
  if (rows.length > 1) throw new Error('Ambiguous observation ID prefix');
  if (rows[0].status !== 'staged') throw new Error('Observation already settled');
  return rows[0];
}

export async function getLatestPendingObservation(sessionKey: string): Promise<any> {
  return (await getDb()).get(`SELECT * FROM staged_observations WHERE status='staged'
    AND session_key=? ORDER BY created_at DESC, rowid DESC LIMIT 1`, sessionKey);
}

// The conditional update and count trigger commit together. A competing settlement
// either observes an already settled row or retries with the new sample count.
export async function commitSettlement(params: {
  id: string; score: number | null; evict: number; cid: string | null;
  priorCount: number; publication: string | null; timestamp: number;
}): Promise<boolean> {
  const database = await getDb();
  const changed = await database.run(`UPDATE staged_observations SET status='settled',
    settled_ibs=?, settled_evict=?, settled_cid=?, settled_at=?, publish_json=?
    WHERE observation_id=? AND status='staged' AND
      (? IS NULL OR COALESCE((SELECT total FROM tool_sample_counts
        WHERE base_target=staged_observations.base_target),0)=?)`,
    params.score, params.evict, params.cid, params.timestamp, params.publication,
    params.id, params.score, params.priorCount);
  if (changed.changes) return true;
  await findObservationReceipt(params.id);
  return false;
}

export async function getToolRetentionStats(baseTarget: string): Promise<{
  distinct_sessions: number;
  recent_evict_rate: number;
  previous_evictions: number;
  previous_count: number;
  total_samples: number;
  avg_ibs: number | null;
}> {
  const database = await getDb();
  const rows = await database.all(
    `SELECT session_key, settled_ibs, settled_evict FROM staged_observations
     WHERE base_target = ? AND status = 'settled' AND settled_ibs IS NOT NULL ORDER BY settled_at DESC LIMIT 50`,
    baseTarget
  );
  const count = await database.get("SELECT total FROM tool_sample_counts WHERE base_target=?", baseTarget);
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
    previous_evictions: recentWindow.slice(0, 9).filter(r => Number(r.settled_evict) > 0).length,
    previous_count: Math.min(9, recentWindow.length),
    recent_evict_rate: recentWindow.length > 0 ? evicts / recentWindow.length : 0,
    total_samples: count?.total ?? 0,
    avg_ibs: avgIbs,
  };
}
