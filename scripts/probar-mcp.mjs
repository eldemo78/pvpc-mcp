import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { dateAdd, localDate } from '../src/pvpc.mjs';

const endpoint = new URL(process.argv[2] ?? 'http://127.0.0.1:8787/mcp');
const secret = process.env.PVPC_MCP_TOKEN;
assert(!endpoint.username && !endpoint.password && !endpoint.search, 'Indica la URL sin credenciales ni parámetros.');
assert(endpoint.protocol === 'https:' || endpoint.origin === 'http://127.0.0.1:8787', 'La conexión remota debe ser HTTPS.');
const headers = secret ? { Authorization: 'Bearer ' + secret } : undefined;
const client = new Client({ name: 'pvpc-smoke-check', version: '0.2.0' });
const transport = new StreamableHTTPClientTransport(endpoint, {
  requestInit: { headers },
  fetch: (url, opts) => fetch(url, { ...opts, signal: AbortSignal.any([opts?.signal ?? new AbortController().signal, AbortSignal.timeout(18000)]) }),
});
const call = async (name, args) => {
  const r = await client.callTool({ name, arguments: args });
  assert(!r.isError, name + ': ' + JSON.stringify(r.structuredContent));
  assert.equal(r.structuredContent?.enlace_fuente, 'https://www.esios.ree.es');
  return r.structuredContent;
};

await client.connect(transport);
try {
  assert.deepEqual((await client.listTools()).tools.map(t => t.name).sort(),
    ['pvpc_mejor_franja', 'pvpc_plan_conjunto', 'pvpc_precios', 'pvpc_recarga_coche']);
  const today = localDate(Date.now());
  const prices = await call('pvpc_precios', { fecha: dateAdd(today, -1) });
  assert(prices.horas.length >= 23 && prices.horas.length <= 25);
  const appliance = await call('pvpc_mejor_franja', { periodo: 'hasta_manana', duracion_minutos: 120, energia_kwh: 1 });
  if (appliance.mejor_franja) {
    assert.equal(appliance.mejor_franja.energia_kwh, 1);
    assert(['ok', 'fuera_de_la_ventana', 'sin_datos_suficientes'].includes(appliance.comparacion.estado));
  } else assert.equal(appliance.estado, 'sin_datos_suficientes');
  const ev = await call('pvpc_recarga_coche', { potencia_kw: 3.7, energia_red_kwh: 8 });
  if (ev.mejor_franja) assert.equal(ev.mejor_franja.energia_kwh, 8);
  else assert.equal(ev.estado, 'sin_datos_suficientes');
  const joint = await call('pvpc_plan_conjunto', { potencia_limite_kw: 5.5, reserva_hogar_kw: 0.6,
    tareas: [{ tipo: 'fases', nombre: 'Electrodomésticos', fases: [{ minutos: 60, potencia_kw: 1, pico_kw: 2 },
      { minutos: 120, potencia_kw: 2.2, pico_kw: 2.6 }] },
    { tipo: 'coche', nombre: 'Coche', potencia_kw: 3.7, energia_red_kwh: 8 }],
  });
  assert(joint.plan ? (joint.plan.tareas.length === 2 && joint.plan.potencia_pico_tareas_kw <= 4.9) :
    ['sin_datos_suficientes', 'no_hay_combinacion_factible', 'no_cabe_en_el_periodo'].includes(joint.estado));
  console.log(JSON.stringify({ herramientas: 4, precios_horas: prices.horas.length,
    comparacion: appliance.comparacion?.estado ?? appliance.estado, franja: appliance.estado, recarga: ev.estado, conjunto: joint.estado }));
} finally {
  await client.close();
}
