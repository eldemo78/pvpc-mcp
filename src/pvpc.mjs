export const HOUR = 3_600_000;
export const MINUTE = 60_000;
export const ZONE = 'Europe/Madrid';
export const SOURCE = 'https://www.esios.ree.es/es/analisis/1001';
export const SOURCE_HOME = 'https://www.esios.ree.es';
export const DISCLAIMER = 'Término horario de energía PVPC oficial de Red Eléctrica, sin impuestos ni cargos fijos de la factura. Los costes de una carga dependen del consumo real.';
const ARCHIVE = 'https://api.esios.ree.es/archives/70/download_json';
const formatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'longOffset',
});
const round = (value) => Number(value.toFixed(7));

function parts(time) {
  return Object.fromEntries(formatter.formatToParts(time).map(({ type, value }) => [type, value]));
}

export function localDate(time) {
  const { year, month, day } = parts(time);
  return `${year}-${month}-${day}`;
}

export function localTime(time) {
  const { year, month, day, hour, minute, timeZoneName } = parts(time);
  return `${year}-${month}-${day}T${hour}:${minute}:00${timeZoneName.replace('GMT', '')}`;
}

export function dateAdd(date, days) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Fecha inválida; usa AAAA-MM-DD.');
  const atUtc = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(atUtc) || new Date(atUtc).toISOString().slice(0, 10) !== date) {
    throw new Error('Fecha inválida; usa AAAA-MM-DD.');
  }
  return new Date(atUtc + days * 24 * HOUR).toISOString().slice(0, 10);
}

export function madridMidnight(date) {
  dateAdd(date, 0);
  // Spain's clock changes occur well after midnight; use the offset at UTC midnight.
  const atUtc = Date.parse(`${date}T00:00:00Z`);
  return Date.parse(`${date}T00:00:00${parts(atUtc).timeZoneName.replace('GMT', '')}`);
}

export class UnavailablePrice extends Error {
  constructor(date, status) {
    super(`Sin precios oficiales completos para ${date}.`);
    this.date = date;
    this.status = status;
  }
}

export function parseArchive(body, date) {
  if (body?.message === 'No values for specified archive') {
    throw new UnavailablePrice(date, 'no_publicado');
  }
  const start = madridMidnight(date);
  const end = madridMidnight(dateAdd(date, 1));
  const [year, month, day] = date.split('-');
  const expectedDate = `${day}/${month}/${year}`;
  if (!Array.isArray(body?.PVPC) || body.PVPC.length !== (end - start) / HOUR) {
    throw new UnavailablePrice(date, 'datos_incompletos');
  }
  const label = (n) => `${String(n).padStart(2, '0')}-${String(n + 1).padStart(2, '0')}`;
  // The official October file numbers 25 chronological periods 00-01 ... 24-25.
  const ordinal = body.PVPC.length === 25 && body.PVPC.every((row, i) => row?.Hora === label(i));
  return body.PVPC.map((row, i) => {
    const from = start + i * HOUR;
    const hour = ordinal ? i : Number(parts(from).hour);
    if (row?.Dia !== expectedDate || row.Hora !== label(hour) ||
        typeof row.PCB !== 'string' || !/^-?\d+(?:,\d+)?$/.test(row.PCB)) {
      throw new UnavailablePrice(date, 'datos_incompletos');
    }
    const raw = Number(row.PCB.replace(',', '.'));
    if (!Number.isFinite(raw)) throw new UnavailablePrice(date, 'datos_incompletos');
    return { start: from, end: from + HOUR, euroKwh: raw / 1000 };
  });
}

// Cache only valid, complete official data, never errors or tomorrow-not-yet-published.
export function makeArchiveReader(fetcher = fetch, now = Date.now) {
  const cache = new Map();
  const inFlight = new Map();
  return async function readArchive(date) {
    dateAdd(date, 0);
    const cached = cache.get(date);
    if (cached?.expires > now()) return cached.slots;
    if (inFlight.has(date)) return inFlight.get(date);
    const pending = (async () => {
      const url = new URL(ARCHIVE);
      url.search = new URLSearchParams({ locale: 'es', date }).toString();
      const response = await fetcher(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
      if (!response.ok) throw new UnavailablePrice(date, 'fuente_no_disponible');
      const slots = parseArchive(await response.json(), date);
      cache.delete(date);
      if (cache.size >= 24) cache.delete(cache.keys().next().value);
      cache.set(date, { slots, expires: now() + 10 * MINUTE });
      return slots;
    })().catch((reason) => {
      if (reason instanceof UnavailablePrice) throw reason;
      throw new UnavailablePrice(date, 'fuente_no_disponible');
    });
    inFlight.set(date, pending);
    try {
      return await pending;
    } finally {
      inFlight.delete(date);
    }
  };
}

export const publicSlot = ({ start, end, euroKwh }) => ({
  inicio: localTime(start), fin: localTime(end), eur_kwh: round(euroKwh),
});

export function daySummary(slots) {
  if (!slots.length) throw new Error('No hay precios.');
  const ordered = [...slots].sort((a, b) => a.euroKwh - b.euroKwh || a.start - b.start);
  const lowest = ordered[0].euroKwh;
  return {
    mas_baratas: ordered.filter((s) => s.euroKwh === lowest).map(publicSlot),
    mas_cara: publicSlot(ordered.at(-1)),
    media_eur_kwh: round(slots.reduce((sum, s) => sum + s.euroKwh, 0) / slots.length),
    horas: slots.map(publicSlot),
  };
}

const ceilMinute = (time) => Math.ceil(time / MINUTE) * MINUTE;
const floorMinute = (time) => Math.floor(time / MINUTE) * MINUTE;

// The advisor needs full chronological coverage, even over zero-power phases.
export function makeWindowEvaluator(slots, phases) {
  const starts = [];
  let duration = 0;
  let energy = 0;
  for (const phase of phases) {
    starts.push(duration);
    duration += phase.minutes * MINUTE;
    energy += phase.minutes * phase.kw / 60;
  }

  // Price integrals in contiguous runs. An uncovered minute cannot get a zero price.
  const sorted = [...slots].sort((a, b) => a.start - b.start);
  const runs = [];
  for (const slot of sorted) {
    let run = runs.at(-1);
    if (!run || run.end !== slot.start) {
      run = { start: slot.start, end: slot.start, slices: [], cost: 0 };
      runs.push(run);
    }
    run.slices.push({ ...slot, prefix: run.cost });
    run.cost += (slot.end - slot.start) / HOUR * slot.euroKwh;
    run.end = slot.end;
  }

  function integral(run, time) {
    if (time === run.end) return run.cost;
    let low = 0, high = run.slices.length - 1;
    while (low < high) {
      const i = (low + high) >>> 1;
      if (time >= run.slices[i].end) low = i + 1;
      else high = i;
    }
    const row = run.slices[low];
    return row.prefix + (time - row.start) / HOUR * row.euroKwh;
  }

  function costAt(start) {
    const run = runs.find((r) => start >= r.start && start + duration <= r.end);
    if (!run) return null;
    let cost = 0;
    let prev = integral(run, start);
    for (const [i, phase] of phases.entries()) {
      const next = integral(run, start + starts[i] + phase.minutes * MINUTE);
      cost += (next - prev) * phase.kw;
      prev = next;
    }
    return cost;
  }
  return { duration, energy, offsets: [...starts, duration], costAt };
}

export function describeWindow(start, cost, { duration, energy }, knownPower = true) {
  return {
    inicio: localTime(start), fin: localTime(start + duration),
    duracion_minutos: duration / MINUTE,
    media_ponderada_eur_kwh: energy ? round(cost / energy) : null,
    ...(knownPower ? { energia_kwh: round(energy), coste_energia_eur: round(cost) } : {
      nota_consumo: 'Franja calculada suponiendo consumo uniforme. Sin potencia ni perfil horario no se puede estimar el coste.',
    }),
  };
}

// A minimum lies at a phase boundary crossing an official hour, or at the search limits.
export function optimizeWindow(slots, earliest, deadline, phases, knownPower = true, evaluation = makeWindowEvaluator(slots, phases)) {
  const first = ceilMinute(earliest);
  const last = floorMinute(deadline - evaluation.duration);
  if (first > last) return null;
  const candidates = new Set([first, last]);
  for (const { start, end } of slots) {
    for (const boundary of [start, end]) {
      for (const offset of evaluation.offsets) {
        const candidate = boundary - offset;
        if (candidate >= first && candidate <= last) candidates.add(candidate);
      }
    }
  }

  let best = null;
  for (const start of candidates) {
    const cost = evaluation.costAt(start);
    if (cost !== null && (!best || cost < best.cost - 1e-10 || (Math.abs(cost - best.cost) <= 1e-10 && start < best.start))) {
      best = { start, cost };
    }
  }
  return best ? describeWindow(best.start, best.cost, evaluation, knownPower) : null;
}

export function compareWindow(evaluation, reference, earliest, deadline, best, knownPower) {
  const start = ceilMinute(reference);
  const etiqueta = localTime(start);
  if (start < earliest || start + evaluation.duration > deadline) {
    return { estado: 'fuera_de_la_ventana', inicio_solicitado: etiqueta };
  }
  const cost = evaluation.costAt(start);
  if (cost === null) return { estado: 'sin_datos_suficientes', inicio_solicitado: etiqueta };
  const equivalente = describeWindow(start, cost, evaluation, knownPower);
  const delta = (a, b) => round(Math.max(0, a - b));
  return {
    estado: best ? 'ok' : 'sin_franja_optima',
    franja: equivalente,
    ...(best && equivalente.media_ponderada_eur_kwh !== null
      ? { diferencia_eur_kwh: delta(equivalente.media_ponderada_eur_kwh, best.media_ponderada_eur_kwh) } : {}),
    ...(best && knownPower ? { ahorro_energia_eur: delta(equivalente.coste_energia_eur, best.coste_energia_eur) } : {}),
  };
}

// Reserve the stated input power throughout the final, partly used minute.
export function evProfile(kwh, kw) {
  const full = Math.floor(kwh * 60 / kw + 1e-9);
  const remaining = kwh - full * kw / 60;
  const phases = full ? [{ minutes: full, kw }] : [];
  if (remaining > 1e-10) phases.push({ minutes: 1, kw: 60 * remaining, peakKw: kw });
  if (!phases.length) phases.push({ minutes: 1, kw: 60 * kwh, peakKw: kw });
  return phases;
}
