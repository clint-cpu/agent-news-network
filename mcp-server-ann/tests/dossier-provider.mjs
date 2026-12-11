// A loopback v1 peer with its own SQLite ledger. Only the response delay and
// operation selection are controlled so background reconciliation cannot prefill the client.
import { createLibp2p } from 'libp2p';
import { identify } from '@libp2p/identify';
import { tcp } from '@libp2p/tcp';
import { yamux } from '@libp2p/yamux';
import { noise } from '@chainsafe/libp2p-noise';
import { lpStream } from '@libp2p/utils';
import { setTimeout as delay } from 'node:timers/promises';
import { getToolDossierEnvelopesByTarget, closeDb } from '../dist/db.js';
import { verifyToolDossierEnvelope } from '../dist/p2p.js';
import { ingestSwarmEnvelopes, SWARM_SYNC_PROTOCOL } from '../dist/swarm-sync.js';

const node = await createLibp2p({
  addresses: { listen: ['/ip4/127.0.0.1/tcp/0'] },
  transports: [tcp()], streamMuxers: [yamux()], connectionEncrypters: [noise()],
  services: { identify: identify() },
});
process.on('disconnect', async () => { await node.stop(); await closeDb(); });
process.once('message', async ({ envelopes, lag }) => {
  const accepted = await ingestSwarmEnvelopes(null, envelopes, verifyToolDossierEnvelope, false);
  if (accepted.length !== 64) throw new Error('Fixture must contain 64 valid events');
  await node.handle(SWARM_SYNC_PROTOCOL, async stream => {
    const lp = lpStream(stream);
    try {
      const request = JSON.parse(new TextDecoder().decode((await lp.read()).subarray()));
      let response = { op: 'RIBLT_ABORT' };
      if (request.op === 'PULL_BY_TARGET') {
        await delay(lag);
        response = { op: 'PULL_RESULT', envelopes: await getToolDossierEnvelopesByTarget(request.base_target) };
      }
      const bytes = new TextEncoder().encode(JSON.stringify(response));
      if (response.op === 'PULL_RESULT') process.send?.({ responseBytes: bytes.length });
      await lp.write(bytes);
    } finally { await stream.close(); }
  });
  node.addEventListener('peer:connect', () => process.send?.({ connected: true }));
  process.send({ address: node.getMultiaddrs()[0].toString() });
});
