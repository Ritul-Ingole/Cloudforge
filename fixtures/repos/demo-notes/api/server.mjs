import http from 'node:http';
import pg from 'pg';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 5 });
const json = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };

http.createServer(async (req, res) => {
  try {
    if (req.method === 'GET' && req.url === '/healthz') {
      await pool.query('SELECT 1');
      return json(res, 200, { status: 'ok' });
    }
    if (req.method === 'GET' && req.url === '/api/notes') {
      const { rows } = await pool.query('SELECT id, title, created_at FROM notes ORDER BY id');
      return json(res, 200, { notes: rows });
    }
    if (req.method === 'POST' && req.url === '/api/notes') {
      let body = '';
      for await (const chunk of req) { body += chunk; if (body.length > 10_000) return json(res, 413, { error: 'too large' }); }
      const title = String(JSON.parse(body || '{}').title ?? '').slice(0, 200);
      if (!title) return json(res, 400, { error: 'title required' });
      const { rows } = await pool.query('INSERT INTO notes (title) VALUES ($1) RETURNING id, title, created_at', [title]);
      return json(res, 201, rows[0]);
    }
    return json(res, 404, { error: 'not found' });
  } catch (err) {
    console.error(err instanceof Error ? err.message : 'error');
    return json(res, 503, { error: 'unavailable' });
  }
}).listen(8080, () => console.log('api listening on 8080'));
