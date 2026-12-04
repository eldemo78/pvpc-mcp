import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { makeHandler } from './fetch-handler.mjs';

const port = Number(process.env.PORT ?? 8787);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT inválido');
const safeHosts = new Set([`localhost:${port}`, `127.0.0.1:${port}`]);
const handle = makeHandler();

createServer(async (req, res) => {
  try {
    if (!safeHosts.has(req.headers.host)) {
      res.writeHead(403).end('Host no permitido');
      return;
    }
    // Use a fixed URL origin; req.url cannot change the destination host.
    if (!req.url?.startsWith('/') || req.url.startsWith('//')) {
      res.writeHead(400).end('URL inválida');
      return;
    }
    const url = `http://${req.headers.host}${req.url}`;
    const request = new Request(url, {
      method: req.method,
      headers: new Headers(req.headers),
      ...(req.method === 'POST' ? { body: Readable.toWeb(req), duplex: 'half' } : {}),
    });
    const answer = await handle(request);
    res.writeHead(answer.status, Object.fromEntries(answer.headers));
    if (answer.body) await pipeline(Readable.fromWeb(answer.body), res);
    else res.end();
  } catch {
    if (!res.headersSent) res.writeHead(500).end('Error del servidor');
    else res.destroy();
  }
}).listen(port, '127.0.0.1', () => {
  console.error(`PVPC MCP: http://127.0.0.1:${port}/mcp`);
});
