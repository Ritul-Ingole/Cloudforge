// Receives CloudForge webhooks on 127.0.0.1 and checks each signature (EVENTS.md section 6).
// CF_WEBHOOK_SECRET is required. CF_RECEIVER_PORT defaults to 4900 (0 picks a free port).
// Answers 200 for a valid signature and 401 for an invalid one. Logs only the event type.
import { createServer } from 'node:http';
import { verifyWebhookSignature } from '@cloudforge/sdk';

const MAX_BODY_BYTES = 1_048_576;

/* eslint-disable no-restricted-properties -- CF-076: the receiver's two documented variables (INTEGRATION.md section 4) */
const secret = process.env.CF_WEBHOOK_SECRET;
const portText = process.env.CF_RECEIVER_PORT ?? '4900';
/* eslint-enable no-restricted-properties */
if (typeof secret !== 'string' || secret === '') {
  console.error('missing environment variable CF_WEBHOOK_SECRET');
  process.exit(1);
}
const port = Number(portText);
if (!Number.isInteger(port) || port < 0 || port > 65_535) {
  console.error('CF_RECEIVER_PORT must be a port number');
  process.exit(1);
}

const server = createServer((req, res) => {
  if (req.method !== 'POST') {
    res.writeHead(405).end();
    return;
  }
  const chunks = [];
  let size = 0;
  let tooBig = false;
  req.on('data', (chunk) => {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) tooBig = true;
    else chunks.push(chunk);
  });
  req.on('end', () => {
    if (tooBig) {
      res.writeHead(413).end();
      return;
    }
    const rawBody = Buffer.concat(chunks);
    const header = req.headers['cloudforge-signature'];
    const ok = typeof header === 'string' && verifyWebhookSignature({ secret, header, rawBody });
    if (!ok) {
      console.log('rejected: invalid signature');
      res.writeHead(401).end();
      return;
    }
    const type = req.headers['cloudforge-event-type'];
    console.log(`event ${typeof type === 'string' ? type : 'unknown'}`);
    res.writeHead(200).end();
  });
});

server.listen(port, '127.0.0.1', () => {
  console.log(`listening on 127.0.0.1:${String(server.address().port)}`);
});
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close(() => process.exit(0)));
