import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { makeHandler } from '../src/fetch-handler.mjs';
import { parseArchive, UnavailablePrice } from '../src/pvpc.mjs';
import { createServer } from '../src/tools.mjs';
import { sample } from './fixtures.mjs';

const today = '2026-12-04';
const fakeNow = () => Date.parse(`${today}T18:00:00+01:00`);
const reader = (date) => {
  if (date !== today) return Promise.reject(new UnavailablePrice(date, 'no_publicado'));
  return Promise.resolve(parseArchive(sample(today), today));
};
const mcp = new URL('http://127.0.0.1:8787/mcp');
const handler = makeHandler({ create: () => createServer({ reader, now: fakeNow }) });

test('real MCP client discoveries and three tool calls over stateless HTTP', async () => {
  const transport = new StreamableHTTPClientTransport(mcp, {
    fetch: (url, options) => handler(new Request(url, options)),
  });
  const client = new Client({ name: 'tests', version: '1' });
  await client.connect(transport);
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name).sort(), ['pvpc_mejor_franja', 'pvpc_precios', 'pvpc_recarga_coche']);
    assert(tools.every(({ annotations }) => annotations.readOnlyHint));

    const prices = await client.callTool({ name: 'pvpc_precios', arguments: { solo_restantes: true } });
    assert.equal(prices.structuredContent.horas.length, 6);
    assert.match(prices.structuredContent.fuente, /Red Eléctrica/);

    const appliances = await client.callTool({ name: 'pvpc_mejor_franja', arguments: { duracion_minutos: 300 } });
    assert.equal(appliances.structuredContent.mejor_franja.duracion_minutos, 300);
    assert.equal(appliances.structuredContent.mejor_franja.coste_energia_eur, undefined);

    const ev = await client.callTool({ name: 'pvpc_recarga_coche', arguments: { potencia_kw: 3.7, energia_red_kwh: 14.8 } });
    assert.equal(ev.structuredContent.estado, 'provisional_solo_datos_publicados');
    assert.equal(ev.structuredContent.mejor_franja.coste_energia_eur, 1.48);

    const insufficient = await client.callTool({ name: 'pvpc_recarga_coche', arguments: { potencia_kw: 3.7, energia_red_kwh: 22.2, hasta: `${today}T23:00:00+01:00` } });
    assert.equal(insufficient.structuredContent.mejor_franja, null);
    assert.equal(insufficient.structuredContent.estado, 'no_cabe_en_el_periodo');
  } finally {
    await client.close();
  }
});

test('HTTP rejects browser requests from foreign origins and bodies above the limit', async () => {
  const badOrigin = await handler(new Request(mcp, { headers: { Origin: 'https://otro.example' } }));
  assert.equal(badOrigin.status, 403);
  const bigBody = await handler(new Request(mcp, {
    method: 'POST', headers: { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' },
    body: JSON.stringify({ fake: 'a'.repeat(17000) }),
  }));
  assert.equal(bigBody.status, 413);
});

test('MCP stdio client lists the same tools', async () => {
  const client = new Client({ name: 'stdio-test', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath, args: ['src/stdio.mjs'], stderr: 'inherit',
  });
  await client.connect(transport);
  try {
    assert.equal((await client.listTools()).tools.length, 3);
  } finally {
    await client.close();
  }
});

test('private Worker fails closed, rejects wrong keys and supports an authenticated MCP client', async () => {
  const { makeWorker } = await import('../src/worker.mjs');
  const worker = makeWorker(handler);
  const remote = new URL('https://pvpc.example/mcp');
  const health = new URL('/health', remote);
  const token = 'ab'.repeat(32);
  const env = { PVPC_MCP_TOKEN: token };
  assert.equal((await worker.fetch(new Request(health), {})).status, 503);
  assert.equal((await worker.fetch(new Request(health), env)).status, 401);
  assert.equal((await worker.fetch(new Request(remote, {
    method: 'POST', headers: { authorization: `Bearer ${'cd'.repeat(32)}` },
  }), env)).status, 401);
  const headers = { authorization: `Bearer ${token}` };
  assert.equal((await worker.fetch(new Request(health, { headers }), env)).status, 200);
  const client = new Client({ name: 'worker-test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(remote, {
    requestInit: { headers },
    fetch: (url, options) => worker.fetch(new Request(url, options), env),
  }));
  try {
    assert.equal((await client.listTools()).tools.length, 3);
  } finally {
    await client.close();
  }
});

test('guest access can be enabled and revoked independently of the owner key', async () => {
  const { makeWorker } = await import('../src/worker.mjs');
  const worker = makeWorker(handler);
  const owner = 'ab'.repeat(32);
  const guest = 'cd'.repeat(32);
  const healthWith = (token) => new Request('https://pvpc.example/health', {
    headers: { authorization: `Bearer ${token}` },
  });
  const primary = { PVPC_MCP_TOKEN: owner };
  const shared = { ...primary, PVPC_MCP_GUEST_TOKEN: guest };
  assert.equal((await worker.fetch(healthWith(guest), primary)).status, 401);
  assert.equal((await worker.fetch(healthWith(guest), shared)).status, 200);
  assert.equal((await worker.fetch(healthWith(owner), shared)).status, 200);
  assert.equal((await worker.fetch(healthWith(guest), { ...primary, PVPC_MCP_GUEST_TOKEN: 'invalid' })).status, 401);
  assert.equal((await worker.fetch(healthWith(guest), { PVPC_MCP_GUEST_TOKEN: guest })).status, 503);
  assert.equal((await worker.fetch(healthWith(owner), primary)).status, 200);
});

test('public access is opt-in and refuses requests when rate limiting is absent or exhausted', async () => {
  const { makeWorker } = await import('../src/worker.mjs');
  const worker = makeWorker(handler);
  const health = new Request('https://pvpc.example/health');
  const enabled = { PVPC_MCP_PUBLIC_MODE: 'true' };
  assert.equal((await worker.fetch(health, enabled)).status, 503);
  assert.equal((await worker.fetch(health, { ...enabled, PVPC_MCP_RATE_LIMITER: { limit: async () => ({ success: false }) } })).status, 429);
  const liveLimit = { limit: async ({ key }) => ({ success: key === '192.0.2.1' }) };
  const addressed = new Request('https://pvpc.example/health', { headers: { 'CF-Connecting-IP': '192.0.2.1' } });
  assert.equal((await worker.fetch(addressed, { ...enabled, PVPC_MCP_RATE_LIMITER: liveLimit })).status, 200);
  assert.equal((await worker.fetch(addressed, { PVPC_MCP_PUBLIC_MODE: 'false', PVPC_MCP_TOKEN: 'ab'.repeat(32), PVPC_MCP_RATE_LIMITER: liveLimit })).status, 401);
});
