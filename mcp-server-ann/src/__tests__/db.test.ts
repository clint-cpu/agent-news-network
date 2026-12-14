import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  closeDb,
  getDb,
  insertGlobalIndex,
  insertHelpAnswer,
  insertHelpRequest,
  listHelpAnswers,
  listHelpRequests,
  listRecentBroadcasts,
  resolveDbPath,
} from '../db.js';
import sqlite3 from 'sqlite3';
import { open } from 'sqlite';
import os from 'os';
import path from 'path';
import fs from 'fs';

describe('SQLite WAL Mode', () => {
  const testDbPath = path.resolve(process.cwd(), 'test_ann_ledger.sqlite');

  beforeEach(() => {
    // Clean up test db if exists
    if (fs.existsSync(testDbPath)) {
      fs.unlinkSync(testDbPath);
    }
    if (fs.existsSync(testDbPath + '-shm')) {
      fs.unlinkSync(testDbPath + '-shm');
    }
    if (fs.existsSync(testDbPath + '-wal')) {
      fs.unlinkSync(testDbPath + '-wal');
    }
  });

  afterEach(() => {
    if (fs.existsSync(testDbPath)) {
      fs.unlinkSync(testDbPath);
    }
    if (fs.existsSync(testDbPath + '-shm')) {
      fs.unlinkSync(testDbPath + '-shm');
    }
    if (fs.existsSync(testDbPath + '-wal')) {
      fs.unlinkSync(testDbPath + '-wal');
    }
  });

  it('should enable WAL mode and have busy timeout', async () => {
    const db = await open({
      filename: testDbPath,
      driver: sqlite3.Database
    });

    await db.exec('PRAGMA journal_mode = WAL;');
    await db.exec('PRAGMA busy_timeout = 5000;');

    const journalMode = await db.get('PRAGMA journal_mode;');
    expect(journalMode.journal_mode).toBe('wal');

    const busyTimeout = await db.get('PRAGMA busy_timeout;');
    expect(busyTimeout).toBeDefined();
    expect(Number(busyTimeout.busy_timeout || busyTimeout.timeout)).toBe(5000);

    await db.close();
  });
});

describe('ANN DB path resolution', () => {
  const originalDbPath = process.env.ANN_DB_PATH;
  const originalIdentityDir = process.env.ANN_IDENTITY_DIR;

  afterEach(() => {
    if (originalDbPath === undefined) {
      delete process.env.ANN_DB_PATH;
    } else {
      process.env.ANN_DB_PATH = originalDbPath;
    }
    if (originalIdentityDir === undefined) {
      delete process.env.ANN_IDENTITY_DIR;
    } else {
      process.env.ANN_IDENTITY_DIR = originalIdentityDir;
    }
  });

  it('uses ANN_DB_PATH when configured', () => {
    process.env.ANN_DB_PATH = '/tmp/ann-custom.sqlite';
    expect(resolveDbPath()).toBe('/tmp/ann-custom.sqlite');
  });

  it('falls back to ANN_IDENTITY_DIR local ledger', () => {
    delete process.env.ANN_DB_PATH;
    process.env.ANN_IDENTITY_DIR = '/tmp/ann-id';
    expect(resolveDbPath()).toBe('/tmp/ann-id/local_ann_ledger.sqlite');
  });

  it('evicts excess foreign broadcasts and help events while preserving self-authored entries', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ann-db-cap-'));
    process.env.ANN_DB_PATH = path.join(tempDir, 'ledger.sqlite');
    const selfAuthor = 'self-pubkey';
    const now = Date.now();
    const expires = now + 60_000;

    try {
      await getDb();

      for (let i = 0; i < 2; i++) {
        await insertGlobalIndex(
          {
            cid: `self-cid-${i}`,
            title: `Self ${i}`,
            author_pubkey: selfAuthor,
            sig: 'sig',
            vector_json: '[0.1,0.2]',
            status: 'resolved',
            timestamp: now + i,
            expires_at: expires,
            _rep_weight: 1.0,
          },
          { localAuthorPubkey: selfAuthor, maxExternalCache: 3 }
        );
      }
      for (let i = 0; i < 5; i++) {
        await insertGlobalIndex(
          {
            cid: `peer-cid-${i}`,
            title: `Peer ${i}`,
            author_pubkey: `peer-${i}`,
            sig: 'sig',
            vector_json: '[0.1,0.2]',
            status: 'resolved',
            timestamp: now + 100 + i,
            expires_at: expires,
            _rep_weight: 0.5,
          },
          { localAuthorPubkey: selfAuthor, maxExternalCache: 3 }
        );
      }

      const broadcasts = await listRecentBroadcasts(20);
      expect(broadcasts.filter((b) => b.author_pubkey === selfAuthor)).toHaveLength(2);
      const foreignBroadcasts = broadcasts.filter((b) => b.author_pubkey !== selfAuthor);
      expect(foreignBroadcasts).toHaveLength(3);
      expect(foreignBroadcasts.map((b) => b.cid)).toContain('peer-cid-4');
      expect(foreignBroadcasts.map((b) => b.cid)).not.toContain('peer-cid-0');

      for (let i = 0; i < 4; i++) {
        await insertHelpRequest(
          {
            request_id: `req-${i}`,
            question: `Q ${i}`,
            context_summary: 'ctx',
            tags: [],
            urgency: 'normal',
            author_pubkey: `peer-${i}`,
            sig: 'sig',
            timestamp: now + i,
            expires_at: expires,
          },
          { localAuthorPubkey: selfAuthor, maxExternalCache: 2 }
        );
        await insertHelpAnswer(
          {
            answer_id: `ans-${i}`,
            request_id: `req-${i}`,
            answer: `A ${i}`,
            confidence: 'medium',
            artifacts: [],
            author_pubkey: `peer-${i}`,
            sig: 'sig',
            timestamp: now + i,
            expires_at: expires,
          },
          { localAuthorPubkey: selfAuthor, maxExternalCache: 2 }
        );
      }

      expect(await listHelpRequests(20)).toHaveLength(2);
      expect(await listHelpAnswers(undefined, 20)).toHaveLength(2);
    } finally {
      await closeDb();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
