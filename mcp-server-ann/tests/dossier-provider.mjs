// Isolated loopback peer with its own SQLite ledger for E2E & M2/M3 integration tests.
// Supports v1.0, v1.1, or dual-stack ('both') protocol modes, artificial lag, bulk seeding,
// fetch failure injection, retention floor, and live late-event injection over IPC.
import { createLibp2p } from 'libp2p';
import { identify } from '@libp2p/identify';
import { tcp } from '@libp2p/tcp';
import { yamux } from '@libp2p/yamux';
import { noise } from '@chainsafe/libp2p-noise';
import { lpStream } from '@libp2p/utils';
import { setTimeout as delay } from 'node:timers/promises';
import {
  bumpDossierMutationVersion,
  closeDb,
  dossierEventId,
  getDb,
  getToolDossierEnvelopesByTarget,
} from '../dist/db.js';
import { verifyToolDossierEnvelope } from '../dist/p2p.js';
import {
  ingestSwarmEnvelopes,
  registerSwarmSyncProtocol,
  SWARM_SYNC_PROTOCOL,
  SWARM_SYNC_PROTOCOL_V1_1,
} from '../dist/swarm-sync.js';

const node = await createLibp2p({
  addresses: { listen: ['/ip4/127.0.0.1/tcp/0'] },
  transports: [tcp()],
  streamMuxers: [yamux()],
  connectionEncrypters: [noise()],
  services: { identify: identify() },
});

process.on('disconnect', async () => {
  await node.stop();
  await closeDb();
});

async function fastBulkInsert(envelopes) {
  const db = await getDb();
  await db.exec('BEGIN IMMEDIATE');
  try {
    for (const env of envelopes) {
      const evMatch = env.a2a_md.match(/^ev:\s*(\S+)/im);
      const envMatch = env.a2a_md.match(/^env:\s*(\S+)/im);
      const targetMatch = env.a2a_md.match(/^target:\s*(\S+)/im);
      const ev = (evMatch?.[1] || (env.kind === 5 ? 'CHALLENGE' : 'DOSSIER')).toUpperCase();
      const envStr = (envMatch?.[1] || 'cursor|model|darwin').toLowerCase();
      const harness = envStr.split('|')[0] || 'cursor';
      const target = (targetMatch?.[1] || 'skill:bulk').toLowerCase();
      const baseTarget = target.split('@')[0];
      const eid = env.id || dossierEventId(env);
      await db.run(
        `INSERT INTO tool_dossiers (
          event_id, cid, kind, ev, target, base_target, env, harness, verdict, ibs, samples,
          intents_json, a2a_md, related_cid, author_pubkey, signature, rep_weight, timestamp, expires_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
          eid, env.cid, env.kind, ev, target, baseTarget, envStr, harness,
          ev === 'CHALLENGE' ? 'AVOID' : 'HIRE', ev === 'CHALLENGE' ? 0.2 : 0.9, 1,
          '["bulk"]', env.a2a_md, env.related_cid ?? null, env.author_pubkey, env.sig,
          1.0, env.timestamp, env.expires_at,
        ]
      );
    }
    await db.exec('COMMIT');
    bumpDossierMutationVersion();
  } catch (err) {
    await db.exec('ROLLBACK');
    throw err;
  }
}

process.once('message', async (init) => {
  const {
    envelopes = [],
    lag = 0,
    protocolMode = 'v1.0',
    failFetch = false,
    measureBytes = false,
    retentionFloorMs = 0,
    fastBulk = false,
  } = init;

  if (envelopes.length > 0) {
    if (fastBulk) {
      await fastBulkInsert(envelopes);
    } else {
      const accepted = await ingestSwarmEnvelopes(
        null,
        envelopes,
        verifyToolDossierEnvelope,
        false,
        new Set(),
        envelopes.length
      );
      if (accepted.length !== envelopes.length) {
        throw new Error(`Fixture expected ${envelopes.length} valid events, ingested ${accepted.length}`);
      }
    }
  }

  if (protocolMode === 'v1.0') {
    await node.handle(SWARM_SYNC_PROTOCOL, async (stream) => {
      const lp = lpStream(stream);
      try {
        const request = JSON.parse(new TextDecoder().decode((await lp.read()).subarray()));
        let response = { op: 'RIBLT_ABORT' };
        if (request.op === 'PULL_BY_TARGET') {
          if (lag > 0) await delay(lag);
          response = {
            op: 'PULL_RESULT',
            envelopes: await getToolDossierEnvelopesByTarget(request.base_target),
          };
        }
        const bytes = new TextEncoder().encode(JSON.stringify(response));
        if (response.op === 'PULL_RESULT') process.send?.({ responseBytes: bytes.length });
        await lp.write(bytes);
      } finally {
        await stream.close();
      }
    });
  } else {
    // Register full production v1.1 (+ optional v1.0) handlers with optional lag/byte instrumentation
    registerSwarmSyncProtocol(node, verifyToolDossierEnvelope, {
      retentionFloorMs: () => retentionFloorMs,
    });
    if (protocolMode === 'v1.1') {
      await node.unhandle(SWARM_SYNC_PROTOCOL);
    }
    if (lag > 0 || failFetch || measureBytes) {
      // Wrap v1.1 handler to inject lag/failure or measure exact response bytes cleanly
      await node.unhandle(SWARM_SYNC_PROTOCOL_V1_1);
      const { getDossierBodiesByCids, getDossierEventsByIds, listDossierManifestByTarget } = await import('../dist/db.js');
      const { b64UrlToHex, encodeCompactFetchPayload, encodeEvCode, hexToB64Url } = await import('../dist/sync-buckets.js');
      await node.handle(SWARM_SYNC_PROTOCOL_V1_1, async (stream) => {
        const lp = lpStream(stream);
        try {
          for (let step = 0; step < 32; step++) {
            let raw;
            try {
              raw = (await lp.read()).subarray();
            } catch {
              break;
            }
            const req = JSON.parse(new TextDecoder().decode(raw));
            if (req.op === 'SYNC_DONE') break;
            if (lag > 0) await delay(lag);
            if (req.op === 'MANIFEST_BY_TARGET') {
              const m = await listDossierManifestByTarget(req.base_target, {
                offset: req.offset ?? 0,
                limit: req.limit ?? 64,
              });
              const envTable = [];
              const envIdx = new Map();
              const items = [];
              for (const e of m.entries) {
                let idx = envIdx.get(e.env);
                if (idx === undefined) {
                  idx = envTable.length;
                  envTable.push(e.env);
                  envIdx.set(e.env, idx);
                }
                items.push([hexToB64Url(e.event_id), hexToB64Url(e.cid), e.size_bytes, encodeEvCode(e.ev), idx, e.timestamp]);
              }
              const bytes = new TextEncoder().encode(JSON.stringify({
                op: 'MANIFEST_RESULT',
                envs: envTable,
                items,
                next_offset: m.nextOffset,
                has_more: m.hasMore,
              }));
              process.send?.({ responseBytes: bytes.length, op: 'MANIFEST_RESULT' });
              await lp.write(bytes);
              continue;
            }
            if (req.op === 'FETCH_EVENTS') {
              if (failFetch) {
                stream.abort?.(new Error('injected fetch failure'));
                return;
              }
              const eids = req.event_ids.map((id) => b64UrlToHex(id));
              const cids = (req.body_cids || []).map((c) => b64UrlToHex(c));
              const evs = await getDossierEventsByIds(eids);
              const bodies = await getDossierBodiesByCids(cids);
              const encoded = encodeCompactFetchPayload({
                events: evs,
                bodiesByCid: bodies,
                requestedBodyCids: new Set(cids),
                maxBytes: req.max_bytes || 49152,
              });
              const bytes = new TextEncoder().encode(JSON.stringify({ op: 'FETCH_RESULT', ...encoded }));
              process.send?.({ responseBytes: bytes.length, op: 'FETCH_RESULT' });
              await lp.write(bytes);
              continue;
            }
            break;
          }
        } finally {
          try { await stream.close(); } catch { stream.abort?.(new Error('closed')); }
        }
      });
    }
  }

  // Runtime IPC commands for M3 dynamic mutation & count inspection
  process.on('message', async (cmd) => {
    if (!cmd || typeof cmd !== 'object') return;
    if (cmd.cmd === 'insert' && Array.isArray(cmd.envelopes)) {
      await fastBulkInsert(cmd.envelopes);
      process.send?.({ ack: cmd.reqId, ok: true });
    } else if (cmd.cmd === 'count') {
      const db = await getDb();
      const row = await db.get('SELECT COUNT(*) AS n FROM dossier_events');
      process.send?.({ ack: cmd.reqId, count: row?.n ?? 0 });
    } else if (cmd.cmd === 'signatures') {
      const db = await getDb();
      process.send?.({ ack: cmd.reqId, rows: await db.all('SELECT event_id, signature FROM dossier_events ORDER BY event_id') });
    } else if (cmd.cmd === 'eventIds') {
      const db = await getDb();
      const rows = await db.all('SELECT event_id FROM dossier_events ORDER BY event_id ASC');
      process.send?.({ ack: cmd.reqId, eventIds: rows.map((r) => r.event_id) });
    }
  });

  node.addEventListener('peer:connect', () => process.send?.({ connected: true }));
  process.send({ address: node.getMultiaddrs()[0].toString(), peerId: node.peerId.toString() });
});
