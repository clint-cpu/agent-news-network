import { describe, it, expect } from 'vitest';
import nacl from 'tweetnacl';
import {
  helpEventId,
  verifyHelpEventSignature,
  normalizeInboundHelpEvent,
  MAX_DOSSIER_TTL_MS,
  MAX_CLOCK_SKEW_MS
} from '../p2p.js';

describe('ANN help event signatures', () => {
  it('verifies a signed help request event', () => {
    const keypair = nacl.sign.keyPair();
    const author_pubkey = Buffer.from(keypair.publicKey).toString('hex');
    const timestamp = Date.now();
    const request_id = 'request-123';
    const id = helpEventId({ author_pubkey, timestamp, kind: 2, request_id });
    const sig = Buffer.from(
      nacl.sign.detached(Buffer.from(id, 'hex'), keypair.secretKey)
    ).toString('hex');

    expect(verifyHelpEventSignature({
      id,
      sig,
      kind: 2,
      author_pubkey,
      timestamp,
      request_id
    }, 2)).toBe(true);
  });

  it('rejects a help answer with the wrong kind', () => {
    expect(verifyHelpEventSignature({
      id: 'bad',
      sig: 'bad',
      kind: 2,
      author_pubkey: 'bad',
      timestamp: Date.now(),
      request_id: 'request-123',
      answer_id: 'answer-123'
    }, 3)).toBe(false);
  });

  it('normalizes inbound help events by clamping oversized TTL and rejecting oversized fields or future timestamps', () => {
    const keypair = nacl.sign.keyPair();
    const author_pubkey = Buffer.from(keypair.publicKey).toString('hex');
    const now = Date.now();
    const request_id = 'req-bound-1';
    const id = helpEventId({ author_pubkey, timestamp: now, kind: 2, request_id });
    const sig = Buffer.from(
      nacl.sign.detached(Buffer.from(id, 'hex'), keypair.secretKey)
    ).toString('hex');

    const validReq = {
      id,
      sig,
      kind: 2,
      request_id,
      question: 'Why does kad-dht time out in clientMode?',
      context_summary: 'Running behind symmetric NAT',
      tags: ['libp2p', 'dht'],
      urgency: 'normal',
      author_pubkey,
      timestamp: now,
      expires_at: now + 365 * 24 * 60 * 60 * 1000,
    };

    const normalized = normalizeInboundHelpEvent(validReq, 2, now);
    expect(normalized).not.toBeNull();
    expect(normalized.expires_at).toBe(now + MAX_DOSSIER_TTL_MS);

    expect(
      normalizeInboundHelpEvent({ ...validReq, question: 'x'.repeat(1001) }, 2, now)
    ).toBeNull();

    const futureTs = now + MAX_CLOCK_SKEW_MS + 60_000;
    const futureId = helpEventId({ author_pubkey, timestamp: futureTs, kind: 2, request_id });
    const futureSig = Buffer.from(
      nacl.sign.detached(Buffer.from(futureId, 'hex'), keypair.secretKey)
    ).toString('hex');
    expect(
      normalizeInboundHelpEvent(
        { ...validReq, id: futureId, sig: futureSig, timestamp: futureTs, expires_at: futureTs + 60_000 },
        2,
        now
      )
    ).toBeNull();
  });
});
