import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  compareWindow, dateAdd, daySummary, DISCLAIMER, evProfile, localDate, localTime, madridMidnight, makeArchiveReader,
  makeWindowEvaluator, optimizeWindow, SOURCE, SOURCE_HOME, ZONE,
} from './pvpc.mjs';
import { optimizePair } from './joint.mjs';

const readArchive = makeArchiveReader();
const dateIso = /^\d{4}-\d{2}-\d{2}$/;
const momentIso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::00)?(?:Z|[+-]\d{2}:\d{2})$/;
const energy = z.number().positive().max(250).describe('Energía, kWh');
const power = z.number().positive().max(30).describe('Potencia media absorbida de red, kW');
const comparison = z.union([z.literal('ahora'), z.string().regex(momentIso)]).optional()
  .describe('Inicio de referencia para decir cuánto ahorras; por defecto ahora. Usa ISO 8601 con offset para una hora concreta.');
const minutes = z.number().int().positive().max(1440).describe('Duración en minutos reales');
const limits = {
  periodo: z.enum(['hoy', 'manana', 'hasta_manana']).optional().describe('Días que pueden contener toda o parte de la franja. Por defecto hoy para aparatos y hasta mañana para el coche.'),
  desde: z.string().regex(momentIso).optional().describe('Límite inicial ISO 8601 con offset, en minutos. No iniciar en el pasado.'),
  hasta: z.string().regex(momentIso).optional().describe('Límite de finalización ISO 8601 con offset, en minutos.'),
};
const phaseSchema = z.object({
  minutos: minutes,
  potencia_kw: z.number().min(0).max(30).describe('Consumo medio de esa fase, en kW; cero para una pausa.'),
  pico_kw: power.optional().describe('Pico estimado de la fase para el límite de potencia; no puede ser inferior al consumo medio.'),
});
const phaseList = z.array(phaseSchema).min(1).max(8);
const inputBounds = {
  desde: limits.desde, hasta: limits.hasta,
};
const taskProfile = z.discriminatedUnion('tipo', [
  z.object({ tipo: z.literal('fases'), fases: phaseList, nombre: z.string().trim().min(1).max(48), ...inputBounds }),
  z.object({ tipo: z.literal('coche'), energia_red_kwh: energy, potencia_kw: power, nombre: z.string().trim().min(1).max(48), ...inputBounds }),
]);
const context = {
  zona: ZONE, territorio: 'Península, Baleares y Canarias (PCB; horas peninsulares)',
  fuente: 'Red Eléctrica de España — www.esios.ree.es', enlace_fuente: SOURCE_HOME,
  ficha: SOURCE, unidad: 'EUR/kWh', alcance: DISCLAIMER,
};
const readonly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };

function response(data, isError = false) {
  const withSource = { ...data, ...context };
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: 'text', text: JSON.stringify(withSource) }],
    structuredContent: withSource,
  };
}

function readBound(input) {
  const date = input.slice(0, 10);
  dateAdd(date, 0);
  const parsed = Date.parse(input);
  if (!Number.isFinite(parsed) || Number(input.slice(11, 13)) >= 24) {
    throw new Error('Hora inválida. Indica una fecha y hora con zona horaria.');
  }
  return parsed;
}

async function availability(reader, dates) {
  const result = await Promise.all(dates.map(async (date) => {
    try {
      return { slots: await reader(date), date };
    } catch (reason) {
      return { date, status: reason?.status ?? 'fuente_no_disponible' };
    }
  }));
  return {
    slots: result.flatMap((day) => day.slots ?? []),
    faltan: result.filter((day) => !day.slots).map(({ date, status }) => ({ fecha: date, estado: status })),
    dias_consultados: result.filter((day) => day.slots).map(({ date }) => date),
  };
}

function horizon(args, now) {
  const today = localDate(now);
  const tomorrow = dateAdd(today, 1);
  const firstDay = args.periodo === 'manana' ? tomorrow : today;
  const lastDay = args.periodo === 'hoy' ? today : tomorrow;
  const earliest = Math.max(now, madridMidnight(firstDay), args.desde ? readBound(args.desde) : -Infinity);
  const deadline = Math.min(madridMidnight(dateAdd(lastDay, 1)), args.hasta ? readBound(args.hasta) : Infinity);
  const availableDays = firstDay === lastDay ? [firstDay] : [firstDay, lastDay];
  return { earliest, deadline, dates: availableDays.filter((day) =>
    madridMidnight(day) < deadline && madridMidnight(dateAdd(day, 1)) > earliest) };
}

function validatePhases(phases) {
  const duration = phases.reduce((sum, p) => sum + p.minutes, 0);
  if (!Number.isFinite(duration) || duration > 1440) throw new Error('Cada tarea puede durar como máximo 24 horas.');
  if (!phases.some((p) => p.kw > 0) || phases.some((p) => p.peakKw !== undefined && p.peakKw < p.kw)) {
    throw new Error('El perfil debe consumir energía y cada pico debe ser mayor o igual que su potencia media.');
  }
  return phases;
}

function readPhases(input) {
  return validatePhases(input.map((p) => ({ minutes: p.minutos, kw: p.potencia_kw, peakKw: p.pico_kw })));
}

const missingNotice = 'No se han comparado los días sin precios oficiales completos. REE indica las 20:20, hora peninsular, como hora habitual del dato del día siguiente.';
const publicHorizon = (start, end) => ({ desde: localTime(Math.ceil(start / 60000) * 60000), hasta: localTime(end) });

async function choose(args, phases, known, reader, now, assumption) {
  validatePhases(phases);
  const { earliest, deadline, dates } = horizon(args, now);
  if (deadline <= earliest) return response({ estado: 'ventana_invalida', mensaje: 'La hora límite debe ser posterior al inicio, dentro de los días solicitados.' }, true);
  const ref = !args.comparar_desde || args.comparar_desde === 'ahora' ? now : readBound(args.comparar_desde);
  const { slots, faltan, dias_consultados } = await availability(reader, dates);
  const evaluator = makeWindowEvaluator(slots, phases);
  const best = optimizeWindow(slots, earliest, deadline, phases, known, evaluator);
  const referencia = compareWindow(evaluator, ref, earliest, deadline, best, known);
  return response({
    estado: best ? (faltan.length ? 'provisional_solo_datos_publicados' : 'ok') :
      (faltan.length ? 'sin_datos_suficientes' : 'no_cabe_en_el_periodo'),
    mejor_franja: best, comparacion: referencia,
    ventana_evaluada: publicHorizon(earliest, deadline),
    dias_consultados, faltan,
    ...(assumption ? { supuesto_consumo: assumption } : {}),
    ...(faltan.length ? { mensaje: missingNotice } : {}),
  });
}

function safely(handler) {
  return async (args) => {
    try {
      return await handler(args);
    } catch (error) {
      return response({ estado: 'entrada_invalida', mensaje: error.message }, true);
    }
  };
}

export function createServer({ reader = readArchive, now = Date.now, Server = McpServer } = {}) {
  const server = new Server({ name: 'pvpc-mcp', version: '0.2.0' }, {
    instructions: 'Usa precios oficiales, cita Red Eléctrica de España y www.esios.ree.es. No adivines precios no publicados ni confundas el término de energía con toda la factura. Las horas son de Madrid. No controla dispositivos. Para el coche, pregunta kWh de red y potencia, o usa kWh de batería con rendimiento explícito. Para coordinar cargas usa pvpc_plan_conjunto y no inventes la potencia disponible ni el consumo de fondo. Trata la diferencia como estimada y provisional si faltan precios.',
  });

  server.registerTool('pvpc_precios', {
    title: 'Consultar precio PVPC y horas más baratas',
    description: 'Precios horarios oficiales de Red Eléctrica y mínimos/máximos. Default: hoy (Europe/Madrid). Expresa los precios en €/kWh.',
    inputSchema: {
      fecha: z.union([z.enum(['hoy', 'manana']), z.string().regex(dateIso)]).optional(),
      solo_restantes: z.boolean().optional().describe('Omitir las horas ya terminadas (incluye la hora en curso).'),
    },
    annotations: readonly,
  }, safely(async ({ fecha = 'hoy', solo_restantes = false }) => {
    const instant = now();
    const today = localDate(instant);
    const date = fecha === 'hoy' ? today : fecha === 'manana' ? dateAdd(today, 1) : dateAdd(fecha, 0);
    if (date > dateAdd(today, 1) || date < dateAdd(today, -365)) {
      return response({ estado: 'fecha_fuera_de_rango', mensaje: 'Consulta desde 365 días atrás hasta mañana.' }, true);
    }
    const { slots, faltan } = await availability(reader, [date]);
    const used = solo_restantes ? slots.filter((slot) => slot.end > instant) : slots;
    if (!used.length) return response({ fecha: date, estado: faltan[0]?.estado ?? 'sin_horas_restantes' });
    return response({ fecha: date, estado: 'ok', solo_restantes, ...daySummary(used) });
  }));

  server.registerTool('pvpc_mejor_franja', {
    title: 'Buscar la franja consecutiva más barata',
    description: 'Busca una franja continua de inicio futuro (p. ej. 300 minutos de lavadora y secadora). Compara con empezar ahora o la hora indicada. Da coste si se indica energía, potencia o un perfil de fases. No combines las formas de describir el consumo.',
    inputSchema: {
      ...limits, comparar_desde: comparison, duracion_minutos: minutes.optional(),
      potencia_kw: power.optional(), energia_kwh: energy.optional().describe('Consumo total estimado en la duración dada; se reparte de forma uniforme.'),
      fases: phaseList.optional().describe('Fases consecutivas, con minutos y potencia media de cada una.'),
    },
    annotations: readonly,
  }, safely(async ({ periodo = 'hoy', desde, hasta, comparar_desde, duracion_minutos, potencia_kw, energia_kwh, fases }) => {
    if (fases ? Boolean(duracion_minutos || potencia_kw || energia_kwh) : !duracion_minutos || Boolean(potencia_kw && energia_kwh)) {
      return response({ estado: 'entrada_invalida', mensaje: 'Indica fases o duración total. Con duración, indica potencia o energía total, pero no ambas.' }, true);
    }
    const phases = fases ? readPhases(fases) : [{
      minutes: duracion_minutos, kw: potencia_kw ?? (energia_kwh ? 60 * energia_kwh / duracion_minutos : 1),
    }];
    return choose({ periodo, desde, hasta, comparar_desde }, phases, Boolean(fases || potencia_kw || energia_kwh), reader, now(),
      energia_kwh ? 'Energía total repartida uniformemente durante toda la duración.' : undefined);
  }));

  server.registerTool('pvpc_recarga_coche', {
    title: 'Encontrar la hora más barata para recargar',
    description: 'Recomienda una carga continua, no envía órdenes al cargador. Compara con empezar ahora o la hora indicada. Usa potencia kW de red y energía kWh de red, o energía de batería con un rendimiento explícito. Para “antes de las 8” pasa el límite con offset.',
    inputSchema: {
      ...limits, comparar_desde: comparison, potencia_kw: power, energia_red_kwh: energy.optional(),
      energia_bateria_kwh: energy.optional(),
      eficiencia: z.number().min(0.5).max(1).optional().describe('Batería / red, solo si se aporta energía de batería. Ejemplo: 0.9 si el usuario acepta ese supuesto.'),
    },
    annotations: readonly,
  }, safely(async ({ periodo = 'hasta_manana', desde, hasta, comparar_desde, potencia_kw, energia_red_kwh, energia_bateria_kwh, eficiencia }) => {
    const hasNetworkEnergy = energia_red_kwh !== undefined;
    if (hasNetworkEnergy ? energia_bateria_kwh !== undefined || eficiencia !== undefined : !energia_bateria_kwh || !eficiencia) {
      return response({ estado: 'entrada_invalida', mensaje: 'Indica kWh de red, o kWh de batería y eficiencia. No mezcles ambos.' }, true);
    }
    const kwh = energia_red_kwh ?? energia_bateria_kwh / eficiencia;
    return choose({ periodo, desde, hasta, comparar_desde }, evProfile(kwh, potencia_kw), true, reader, now(),
      'Potencia de red constante; redondeo del final al minuto. No se modelan las reducciones de potencia del coche.');
  }));

  server.registerTool('pvpc_plan_conjunto', {
    title: 'Coordinar dos cargas eléctricas sin superar un límite',
    description: 'Planifica dos tareas continuas a la vez (p. ej., lavadora y secadora consecutivas como un perfil y coche como otra tarea). Busca el mínimo de coste en la cuadrícula indicada, de 15 minutos por defecto. Necesita límite de potencia y perfiles. Solo asesora: no mide el consumo real ni enciende nada.',
    inputSchema: {
      ...limits,
      paso_inicio_minutos: z.union([z.literal(15), z.literal(30), z.literal(60)]).optional(),
      potencia_limite_kw: power.describe('Límite total que quieres respetar en toda la franja. Si cambia por periodo, usa un mínimo seguro o acota la franja.'),
      reserva_hogar_kw: z.number().min(0).max(30).describe('Potencia que se deja libre para otros consumos. Usa cero solo si ese supuesto es explícito.'),
      tareas: z.tuple([taskProfile, taskProfile]).describe('Dos grupos. Cada tarea puede tener su propio límite de inicio y fin.'),
    }, annotations: readonly,
  }, safely(async ({ periodo = 'hasta_manana', desde, hasta, paso_inicio_minutos = 15, potencia_limite_kw, reserva_hogar_kw, tareas }) => {
    const { earliest, deadline, dates } = horizon({ periodo, desde, hasta }, now());
    if (deadline <= earliest || reserva_hogar_kw >= potencia_limite_kw || tareas[0].nombre === tareas[1].nombre) {
      return response({ estado: 'entrada_invalida', mensaje: 'La ventana y potencia disponible deben ser positivas; pon un nombre distinto a cada tarea.' }, true);
    }
    const tasks = tareas.map((t) => ({
      name: t.nombre, phases: t.tipo === 'coche' ? validatePhases(evProfile(t.energia_red_kwh, t.potencia_kw)) : readPhases(t.fases),
      earliest: t.desde ? readBound(t.desde) : undefined, deadline: t.hasta ? readBound(t.hasta) : undefined,
    }));
    if (tasks.some((t) => (t.deadline ?? deadline) <= (t.earliest ?? earliest))) {
      return response({ estado: 'entrada_invalida', mensaje: 'Una de las tareas tiene una hora límite anterior o igual a su inicio.' }, true);
    }
    const { slots, faltan, dias_consultados } = await availability(reader, dates);
    const result = optimizePair(slots, { earliest, deadline, step: paso_inicio_minutos, tasks,
      availableKw: Number((potencia_limite_kw - reserva_hogar_kw).toFixed(7)) });
    const estado = faltan.length && result.estado !== 'potencia_insuficiente'
      ? (result.plan ? 'provisional_solo_datos_publicados' : 'sin_datos_suficientes') : result.estado;
    return response({ ...result, estado, paso_inicio_minutos, dias_consultados, faltan,
      ventana_evaluada: publicHorizon(earliest, deadline), reserva_hogar_kw, potencia_limite_kw,
      aviso_potencia: 'Usa potencias estimadas, no mide el hogar. Si no se indican picos, cada fase usa su potencia media. No sustituye una protección eléctrica ni garantiza que no salte el limitador.',
      ...(faltan.length ? { mensaje: missingNotice } : {}),
    });
  }));

  return server;
}
