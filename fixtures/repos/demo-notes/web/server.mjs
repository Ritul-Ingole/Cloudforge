import http from 'node:http';
import { readFile } from 'node:fs/promises';

const apiUrl = process.env.API_URL ?? 'http://localhost:8080';
const index = await readFile(new URL('./public/index.html', import.meta.url));

http.createServer(async (req, res) => {
  if (req.url === '/' || req.url === '/index.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(index);
  }
  if (req.url?.startsWith('/api/')) {
    try {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const upstream = await fetch(apiUrl + req.url, { method: req.method, headers: { 'content-type': 'application/json' },
        body: ['GET', 'HEAD'].includes(req.method ?? 'GET') ? undefined : Buffer.concat(chunks) });
      res.writeHead(upstream.status, { 'content-type': 'application/json' });
      return res.end(Buffer.from(await upstream.arrayBuffer()));
    } catch {
      res.writeHead(502, { 'content-type': 'application/json' });
      return res.end('{"error":"api unavailable"}');
    }
  }
  res.writeHead(404); res.end();
}).listen(3000, () => console.log('web listening on 3000'));
