import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { reconcileSetsInMemory } from '../swarm-sync.js';
import {
  getCachedPeerMultiaddrs,
  normalizeCacheableMultiaddr,
  recordConnectedPeer,
} from '../peer-mesh.js';
import { closeDb, insertToolDossier, listToolDossiersByTarget } from '../db.js';

function makeSha256Hex(label: string): string {
  return crypto.createHash('sha256').update(label).digest('hex');
}

describe('RIBLT Rateless Set Reconciliation & Equal-Peer Mesh Cache', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ann-riblt-test-'));
    process.env.ANN_IDENTITY_DIR = tempDir;
    process.env.ANN_DB_PATH = path.join(tempDir, 'ledger.sqlite');
  });

  afterEach(async () => {
    await closeDb();
    delete process.env.ANN_IDENTITY_DIR;
    delete process.env.ANN_DB_PATH;
    delete process.env.ANN_ALLOW_LOCAL_PEER_CACHE;
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('converges in 1 tiny frame when two 2,000-item dossier sets are already identical', () => {
    const shared = Array.from({ length: 2000 }, (_, i) => makeSha256Hex(`shared-${i}`));
    const result = reconcileSetsInMemory(shared, shared);

    expect(result.framesSent).toBe(1);
    expect(result.missingOnA).toEqual([]);
    expect(result.missingOnB).toEqual([]);
    // Only 16 RIBLT coded symbols (~a few hundred bytes) instead of 2000 * 64B = 128KB
    expect(result.bytesSent).toBeLessThan(1500);
  });

  it('precisely isolates 20 bidirectional differences across two 2,000-item sets in O(|A Δ B|) bytes', () => {
    const shared = Array.from({ length: 1990 }, (_, i) => makeSha256Hex(`common-${i}`));
    const uniqueA = Array.from({ length: 10 }, (_, i) => makeSha256Hex(`only-A-${i}`));
    const uniqueB = Array.from({ length: 10 }, (_, i) => makeSha256Hex(`only-B-${i}`));

    const res = reconcileSetsInMemory([...shared, ...uniqueA], [...shared, ...uniqueB]);

    expect(res.missingOnA.sort()).toEqual([...uniqueB].sort());
    expect(res.missingOnB.sort()).toEqual([...uniqueA].sort());
    // 20 differences resolved in < 8KB vs > 256KB full exchange
    expect(res.bytesSent).toBeLessThan(8192);
  });

  it('filters ephemeral circuit-relay and wildcard addrs while caching reachable ordinary peers', () => {
    expect(
      normalizeCacheableMultiaddr(
        '/ip4/203.0.113.5/tcp/41230/p2p/12D3KooWRelay/p2p-circuit/p2p/12D3KooWTarget',
        '12D3KooWTarget'
      )
    ).toBeNull();
    expect(normalizeCacheableMultiaddr('/ip4/0.0.0.0/tcp/41230', '12D3KooWTarget')).toBeNull();

    recordConnectedPeer({
      peerId: '12D3KooWOrdinaryPeerA',
      multiaddrs: ['/ip4/198.51.100.42/tcp/51234/ws'],
      isDirect: true,
    });
    recordConnectedPeer({
      peerId: '12D3KooWOrdinaryPeerB',
      multiaddrs: ['/ip6/2001:db8::88/tcp/51235'],
      isDirect: true,
    });

    const cached = getCachedPeerMultiaddrs(10);
    expect(cached).toContain('/ip4/198.51.100.42/tcp/51234/ws/p2p/12D3KooWOrdinaryPeerA');
    expect(cached).toContain('/ip6/2001:db8::88/tcp/51235/p2p/12D3KooWOrdinaryPeerB');
  });

  it('enforces bounded LRU external seeder cache while preserving 100% of self-authored dossiers', async () => {
    const selfPubkey = 'self-pubkey-hex';
    const expires = Date.now() + 60_000;

    // Insert 3 self-authored dossiers
    for (let i = 0; i < 3; i++) {
      await insertToolDossier(
        {
          cid: `self-cid-${i}`,
          kind: 4,
          ev: 'DOSSIER',
          target: 'mcp:npm/tool-x',
          base_target: 'mcp:npm/tool-x',
          env: `cursor-${i}|sonnet|darwin`,
          harness: `cursor-${i}`,
          verdict: 'HIRE',
          ibs: 0.9,
          samples: 2,
          intents: ['test'],
          a2a_md: '---\nann: a2a-md/1.0\n---',
          author_pubkey: selfPubkey,
          signature: 'sig',
          timestamp: 1000 + i,
          expires_at: expires,
        },
        { localAuthorPubkey: selfPubkey, maxExternalCache: 4 }
      );
    }

    // Insert 7 foreign dossiers with cap = 4 -> oldest/lowest-rep 3 foreign entries evicted
    for (let i = 0; i < 7; i++) {
      await insertToolDossier(
        {
          cid: `foreign-cid-${i}`,
          kind: 4,
          ev: 'DOSSIER',
          target: 'mcp:npm/tool-x',
          base_target: 'mcp:npm/tool-x',
          env: 'claude-code|opus|linux',
          harness: 'claude-code',
          verdict: 'HIRE',
          ibs: 0.85,
          samples: 1,
          intents: ['test'],
          a2a_md: '---\nann: a2a-md/1.0\n---',
          author_pubkey: `foreign-pubkey-${i}`,
          signature: 'sig',
          rep_weight: 1.0,
          timestamp: 2000 + i,
          expires_at: expires,
        },
        { localAuthorPubkey: selfPubkey, maxExternalCache: 4 }
      );
    }

    const remaining = await listToolDossiersByTarget('mcp:npm/tool-x', 50);
    const selfRemaining = remaining.filter((r) => r.author_pubkey === selfPubkey);
    const foreignRemaining = remaining.filter((r) => r.author_pubkey !== selfPubkey);

    expect(selfRemaining).toHaveLength(3);
    expect(foreignRemaining).toHaveLength(4);
    expect(foreignRemaining.map((r) => r.cid)).toContain('foreign-cid-6');
    expect(foreignRemaining.map((r) => r.cid)).not.toContain('foreign-cid-0');
  });
});
