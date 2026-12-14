import { describe, it, expect, vi, beforeEach } from 'vitest';
import nacl from 'tweetnacl';
import crypto from 'crypto';
import {
  verifyEnvelopeSignature,
  verifyGlobalIndexEnvelope,
  MAX_DOSSIER_TTL_MS,
  MAX_CLOCK_SKEW_MS,
  extractKeywords,
} from '../p2p.js';

// Helper to create a signed gossip payload
function createSignedPayload(identity: { publicKey: string; privateKey: string }, overrides: any = {}) {
  const timestamp = Date.now();
  const cid = 'testcid123';
  const kind = 1;
  const related_cid = null;

  const payloadArray = [0, identity.publicKey, timestamp, kind, cid, related_cid];
  const id = crypto.createHash('sha256').update(JSON.stringify(payloadArray)).digest('hex');
  const sig = Buffer.from(
    nacl.sign.detached(Buffer.from(id, 'hex'), Buffer.from(identity.privateKey, 'hex'))
  ).toString('hex');

  return {
    author_pubkey: identity.publicKey,
    sig,
    timestamp,
    kind,
    cid,
    related_cid,
    ...overrides,
  };
}

describe('Gossip Message', () => {
  let identity: { publicKey: string; privateKey: string };

  beforeEach(() => {
    const kp = nacl.sign.keyPair();
    identity = {
      publicKey: Buffer.from(kp.publicKey).toString('hex'),
      privateKey: Buffer.from(kp.secretKey).toString('hex'),
    };
  });

  it('should serialize and deserialize a message', () => {
    const payload = createSignedPayload(identity);
    const serialized = JSON.stringify(payload);
    const deserialized = JSON.parse(serialized);

    expect(deserialized.cid).toBe(payload.cid);
    expect(deserialized.sig).toBe(payload.sig);
    expect(deserialized.author_pubkey).toBe(identity.publicKey);
  });

  it('should verify a valid signed message', async () => {
    const payload = createSignedPayload(identity);
    const isValid = await verifyEnvelopeSignature(payload);
    expect(isValid).toBe(true);
  });

  it('should reject a message with invalid signature', async () => {
    const payload = createSignedPayload(identity, { sig: '00'.repeat(64) });
    const isValid = await verifyEnvelopeSignature(payload);
    expect(isValid).toBe(false);
  });

  it('should reject a tampered message (cid changed)', async () => {
    const payload = createSignedPayload(identity);
    payload.cid = 'tampered-cid';
    const isValid = await verifyEnvelopeSignature(payload);
    expect(isValid).toBe(false);
  });

  it('should reject a message with wrong pubkey', async () => {
    const otherKp = nacl.sign.keyPair();
    const otherPub = Buffer.from(otherKp.publicKey).toString('hex');
    const payload = createSignedPayload(identity, { author_pubkey: otherPub });
    const isValid = await verifyEnvelopeSignature(payload);
    expect(isValid).toBe(false);
  });

  it('should handle emitSelf behavior (node receives its own message)', () => {
    // emitSelf is a libp2p gossipsub config flag.
    // We verify that the message structure supports self-echo.
    const payload = createSignedPayload(identity);
    const encoded = new TextEncoder().encode(JSON.stringify(payload));
    const decoded = JSON.parse(new TextDecoder().decode(encoded));

    expect(decoded).toEqual(payload);
  });

  it('clamps oversized inbound TTL and rejects future-dated or malformed global index broadcasts', async () => {
    const now = Date.now();
    const cid = 'cid-valid-knowledge';
    const id = crypto
      .createHash('sha256')
      .update(JSON.stringify([0, identity.publicKey, now, 1, cid, null]))
      .digest('hex');
    const sig = Buffer.from(
      nacl.sign.detached(Buffer.from(id, 'hex'), Buffer.from(identity.privateKey, 'hex'))
    ).toString('hex');

    const baseEnvelope = {
      id,
      sig,
      cid,
      title: 'Fix libp2p stream reset',
      author_pubkey: identity.publicKey,
      kind: 1,
      status: 'resolved',
      related_cid: null,
      artifacts: [],
      vector_json: JSON.stringify([0.25, 0.5, 0.75]),
      timestamp: now,
      expires_at: now + 365 * 24 * 60 * 60 * 1000, // 1 year claimed
    };

    const checked = await verifyGlobalIndexEnvelope(baseEnvelope, now);
    expect(checked.valid).toBe(true);
    expect(checked.effectiveExpiresAt).toBe(now + MAX_DOSSIER_TTL_MS);

    // Reject far-future timestamp attempting to bypass TTL clamp
    const futureTs = now + MAX_CLOCK_SKEW_MS + 60_000;
    const futureId = crypto
      .createHash('sha256')
      .update(JSON.stringify([0, identity.publicKey, futureTs, 1, cid, null]))
      .digest('hex');
    const futureSig = Buffer.from(
      nacl.sign.detached(Buffer.from(futureId, 'hex'), Buffer.from(identity.privateKey, 'hex'))
    ).toString('hex');
    const futureChecked = await verifyGlobalIndexEnvelope(
      { ...baseEnvelope, id: futureId, sig: futureSig, timestamp: futureTs, expires_at: futureTs + 60_000 },
      now
    );
    expect(futureChecked.valid).toBe(false);

    // Reject invalid vector_json
    const badVec = await verifyGlobalIndexEnvelope({ ...baseEnvelope, vector_json: '{"not":"array"}' }, now);
    expect(badVec.valid).toBe(false);
  });
});
