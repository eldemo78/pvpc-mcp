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

function integrate(slots, start, end, power) {
  let remaining = end - start;
  let cost = 0;
  for (const slot of slots) {
    const overlap = Math.max(0, Math.min(end, slot.end) - Math.max(start, slot.start));
    remaining -= overlap;
    cost += overlap / HOUR * power * slot.euroKwh;
  }
  return remaining === 0 ? cost : null;
}

// For each load phase, cost is piecewise linear in start time. A minimum lies at a
// phase boundary crossing an official hour, or at the search limits.
export function optimizeWindow(slots, earliest, deadline, phases, knownPower = true) {
  const durations = phases.map((phase) => phase.minutes * MINUTE);
  const total = durations.reduce((sum, value) => sum + value, 0);
  const first = ceilMinute(earliest);
  const last = floorMinute(deadline - total);
  if (first > last) return null;
  const phaseOffsets = [0];
  for (const duration of durations) phaseOffsets.push(phaseOffsets.at(-1) + duration);
  const candidates = new Set([first, last]);
  for (const { start, end } of slots) {
    for (const boundary of [start, end]) {
      for (const offset of phaseOffsets) {
        const candidate = boundary - offset;
        if (candidate >= first && candidate <= last) candidates.add(candidate);
      }
    }
  }

  let best = null;
  for (const start of candidates) {
    let cost = 0;
    let valid = true;
    for (const [i, phase] of phases.entries()) {
      // Validate entire time coverage, even if a phase consumes no energy.
      const costForPhase = integrate(slots, start + phaseOffsets[i], start + phaseOffsets[i + 1], phase.kw);
      if (costForPhase === null) {
        valid = false;
        break;
      }
      cost += costForPhase;
    }
    if (valid && (!best || cost < best.cost - 1e-10 || (Math.abs(cost - best.cost) <= 1e-10 && start < best.start))) {
      best = { start, cost };
    }
  }
  if (!best) return null;
  const energy = phases.reduce((sum, phase) => sum + phase.minutes * phase.kw / 60, 0);
  return {
    inicio: localTime(best.start), fin: localTime(best.start + total),
    duracion_minutos: total / MINUTE,
    media_ponderada_eur_kwh: energy ? round(best.cost / energy) : null,
    ...(knownPower ? { energia_kwh: round(energy), coste_energia_eur: round(best.cost) } : {
      nota_consumo: 'Franja calculada suponiendo consumo uniforme. Sin potencia ni perfil horario no se puede estimar el coste.',
    }),
  };
}
