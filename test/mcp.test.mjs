import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { makeHandler } from '../src/fetch-handler.mjs';
import { parseArchive, UnavailablePrice } from '../src/pvpc.mjs';
import { createServer } from '../src/tools.mjs';
import { Client as ModernClient, StreamableHTTPClientTransport as ModernTransport } from "@modelcontextprotocol/client";
import { McpServer as ModernServer } from "@modelcontextprotocol/server";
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
    assert.deepEqual(tools.map((tool) => tool.name).sort(), ['pvpc_mejor_franja', 'pvpc_plan_conjunto', 'pvpc_precios', 'pvpc_recarga_coche']);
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
    assert.equal((await client.listTools()).tools.length, 4);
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
    assert.equal((await client.listTools()).tools.length, 4);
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

test('tool comparison keeps the same consumption and supports a joint plan with matching bounds', async () => {
  const client = new Client({ name: 'planner-test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(mcp, {
    fetch: (url, options) => handler(new Request(url, options)),
  }));
  try {
    const compare = (await client.callTool({ name: 'pvpc_mejor_franja', arguments: {
      duracion_minutos: 120, energia_kwh: 3, comparar_desde: today + 'T20:00+01:00',
    }})).structuredContent;
    assert.equal(compare.comparacion.estado, 'ok');
    assert.equal(compare.comparacion.franja.energia_kwh, 3);
    assert.equal(compare.mejor_franja.energia_kwh, 3);
    assert(compare.comparacion.ahorro_energia_eur >= 0);
    const external = (await client.callTool({ name: 'pvpc_mejor_franja', arguments: {
      duracion_minutos: 120, comparar_desde: today + 'T23:00+01:00',
    }})).structuredContent;
    assert.equal(external.comparacion.estado, 'fuera_de_la_ventana');
    assert.equal(external.mejor_franja.coste_energia_eur, undefined);
    const planned = (await client.callTool({ name: 'pvpc_plan_conjunto', arguments: {
      periodo: 'hasta_manana', potencia_limite_kw: 5.5, reserva_hogar_kw: 0.5,
      tareas: [{ tipo: 'fases', nombre: 'Lavadora y secadora', fases: [{ minutos: 60, potencia_kw: 2, pico_kw: 3 }] },
        { tipo: 'coche', nombre: 'Coche', potencia_kw: 3.7, energia_red_kwh: 5 }],
    }})).structuredContent;
    assert.equal(planned.estado, 'provisional_solo_datos_publicados');
    assert(planned.plan.potencia_pico_tareas_kw <= 5);
    assert.equal(planned.plan.tareas.length, 2);
    const noProfile = await client.callTool({ name: 'pvpc_mejor_franja', arguments: {
      fases: [{ minutos: 45, potencia_kw: 0 }],
    } });
    assert.equal(noProfile.isError, true);
    assert.equal(noProfile.structuredContent.estado, 'entrada_invalida');
  } finally { await client.close(); }
});

test('2026 discovery and all four tools over anonymous Worker HTTP', async () => {
  const { makeWorker } = await import('../src/worker.mjs');
  const worker = makeWorker(makeHandler({
    createModern: () => createServer({ reader, now: fakeNow, Server: ModernServer }),
  }));
  const methods = [];
  const statuses = [];
  const env = {
    PVPC_MCP_PUBLIC_MODE: 'true',
    PVPC_MCP_RATE_LIMITER: { limit: async () => ({ success: true }) },
  };
  const client = new ModernClient({ name: 'pvpc-2026-test', version: '1' }, {
    versionNegotiation: { mode: { pin: '2026-07-28' } },
  });
  await client.connect(new ModernTransport(mcp, {
    fetch: async (url, opts) => {
      const req = new Request(url, opts);
      if (req.method === 'POST') {
        methods.push((await req.clone().json()).method);
        assert.equal(req.headers.get('mcp-protocol-version'), '2026-07-28');
      }
      const res = await worker.fetch(req, env);
      if (req.method === 'POST') statuses.push(res.status);
      return res;
    },
  }));
  try {
    assert.deepEqual((await client.listTools()).tools.map(t => t.name).sort(), [
      'pvpc_mejor_franja', 'pvpc_plan_conjunto', 'pvpc_precios', 'pvpc_recarga_coche',
    ]);
    const call = async (name, args) => {
      const result = await client.callTool({ name, arguments: args });
      assert.equal(result.isError, undefined, JSON.stringify(result));
      return result.structuredContent;
    };
    assert.equal((await call('pvpc_precios', { solo_restantes: true })).horas.length, 6);
    assert.equal((await call('pvpc_mejor_franja', { duracion_minutos: 300 })).mejor_franja.duracion_minutos, 300);
    assert.equal((await call('pvpc_recarga_coche', { potencia_kw: 3.7, energia_red_kwh: 14.8 })).mejor_franja.coste_energia_eur, 1.48);
    const plan = await call('pvpc_plan_conjunto', {
      periodo: 'hasta_manana', potencia_limite_kw: 5.5, reserva_hogar_kw: 0.5,
      tareas: [{ tipo: 'fases', nombre: 'Lavadora', fases: [{ minutos: 60, potencia_kw: 2, pico_kw: 3 }] },
        { tipo: 'coche', nombre: 'Coche', potencia_kw: 3.7, energia_red_kwh: 5 }],
    });
    assert.equal(plan.plan.tareas.length, 2);
    assert(plan.plan.potencia_pico_tareas_kw <= 5);
    assert.deepEqual(methods, ['server/discover', 'tools/list', ...Array(4).fill('tools/call')]);
    assert.deepEqual(statuses, Array(6).fill(200));
  } finally { await client.close(); }
});
