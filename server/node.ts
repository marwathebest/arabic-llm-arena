// Runs the same Worker (src/index.ts) on plain Node.js, for hosts like Render.
// It provides what Cloudflare normally gives the Worker:
//   env.DB     → Postgres when DATABASE_URL is set (Render), otherwise a local SQLite file
//   env.ASSETS → the files in /public
//   ctx        → waitUntil() that just lets the promise run
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, resolve } from 'node:path';
import { Readable } from 'node:stream';
import worker from '../src/index.ts';
import { openDatabase } from './db.ts';

const PORT = Number(process.env.PORT || 8787);
const PUBLIC_DIR = resolve(import.meta.dirname, '../public');

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

const assets = {
  async fetch(req: Request): Promise<Response> {
    let path = decodeURIComponent(new URL(req.url).pathname);
    if (path.endsWith('/')) path += 'index.html';
    const file = normalize(join(PUBLIC_DIR, path));
    if (!file.startsWith(PUBLIC_DIR)) return new Response('Not found', { status: 404 });
    try {
      const body = await readFile(file);
      return new Response(body, { headers: { 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream' } });
    } catch {
      return new Response('Not found', { status: 404 });
    }
  },
};

const env = { ...process.env, DB: await openDatabase(), ASSETS: assets } as any;
const ctx = {
  waitUntil(p: Promise<unknown>) {
    p.catch((err) => console.error('background task failed:', err));
  },
  passThroughOnException() {},
} as any;

function toRequest(req: IncomingMessage): Request {
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue;
    headers.set(k, Array.isArray(v) ? v.join(', ') : v);
  }
  // The Worker rate-limits by CF-Connecting-IP. Never trust a client-sent one;
  // behind Render's proxy the real client is the first X-Forwarded-For entry.
  const forwarded = String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim();
  headers.set('CF-Connecting-IP', forwarded || req.socket.remoteAddress || 'unknown');
  const url = `http://${req.headers.host ?? 'localhost'}${req.url}`;
  const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
  return new Request(url, {
    method: req.method,
    headers,
    body: hasBody ? (Readable.toWeb(req) as ReadableStream) : undefined,
    // @ts-expect-error Node needs this for streamed request bodies
    duplex: hasBody ? 'half' : undefined,
  });
}

async function send(res: ServerResponse, response: Response) {
  res.statusCode = response.status;
  response.headers.forEach((v, k) => res.setHeader(k, v));
  if (response.headers.get('content-type')?.includes('text/event-stream')) res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
  if (!response.body) return res.end();
  const reader = response.body.getReader();
  res.on('close', () => reader.cancel().catch(() => {}));
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    res.write(value);
  }
  res.end();
}

createServer(async (req, res) => {
  try {
    if (req.url === '/healthz') return void res.end('ok');
    await send(res, await worker.fetch(toRequest(req), env, ctx));
  } catch (err) {
    console.error(err);
    if (!res.headersSent) res.statusCode = 500;
    res.end();
  }
}).listen(PORT, () => console.log(`Arabic LLM Arena on http://localhost:${PORT}`));
