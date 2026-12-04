import { describeWindow, localTime, makeWindowEvaluator, MINUTE } from './pvpc.mjs';

const EPS = 1e-9;
const peak = (phase) => phase.peakKw ?? phase.kw;

function offsets(phases) {
  let offset = 0;
  return phases.map((phase) => {
    const row = { from: offset, to: offset + phase.minutes, kw: peak(phase) };
    offset = row.to;
    return row;
  });
}

// With offset d = B.start - A.start, overlapping [a,b) and [c+d,e+d)
// is equivalent to a-e < d < b-c. Use integral minutes to merge intervals.
function forbiddenStarts(a, b, watts) {
  const invalid = [];
  for (const x of a) for (const y of b) {
    if (x.kw + y.kw > watts + EPS) invalid.push([x.from - y.to + 1, x.to - y.from - 1]);
  }
  invalid.sort((x, y) => x[0] - y[0]);
  const merged = [];
  for (const [from, to] of invalid) {
    if (from > to) continue;
    if (merged.length && merged.at(-1)[1] + 1 >= from) merged.at(-1)[1] = Math.max(merged.at(-1)[1], to);
    else merged.push([from, to]);
  }
  return merged;
}

function isForbidden(sorted, value) {
  let low = 0, high = sorted.length - 1;
  while (low <= high) {
    const m = (low + high) >>> 1;
    if (value < sorted[m][0]) high = m - 1;
    else if (value > sorted[m][1]) low = m + 1;
    else return true;
  }
  return false;
}

function candidates(task, slots, grid, earliest, deadline) {
  const evaluation = makeWindowEvaluator(slots, task.phases);
  const first = Math.ceil(Math.max(earliest, task.earliest ?? earliest) / grid) * grid;
  const last = Math.min(deadline, task.deadline ?? deadline) - evaluation.duration;
  const candidates = [];
  for (let start = first; start <= last; start += grid) {
    const cost = evaluation.costAt(start);
    if (cost !== null) candidates.push({ start, cost });
  }
  // Integral subtraction can introduce floating-point noise in equal-price slots.
  const comparable = (cost) => Math.round(cost / EPS);
  candidates.sort((a, b) => comparable(a.cost) - comparable(b.cost) || a.start - b.start);
  return { candidates, evaluation };
}

const report = (job, option, evals) => ({ tarea: job.name, ...describeWindow(option.start, option.cost, evals) });

function peakOfPlan(profiles, starts) {
  const edges = new Map();
  for (const [i, phases] of profiles.entries()) for (const { from, to, kw } of phases) {
    const start = starts[i] + from * MINUTE, end = starts[i] + to * MINUTE;
    edges.set(start, (edges.get(start) ?? 0) + kw);
    edges.set(end, (edges.get(end) ?? 0) - kw);
  }
  let load = 0, highest = 0;
  for (const [, delta] of [...edges].sort(([a],[b]) => a-b)) {
    load += delta;
    highest = Math.max(highest, load);
  }
  return Number(highest.toFixed(5));
}

export function optimizePair(slots, { earliest, deadline, step, tasks, availableKw }) {
  const grid = step * MINUTE;
  const profiles = tasks.map((job) => offsets(job.phases));
  if (profiles.some((entries) => entries.some((p) => p.kw > availableKw + EPS))) {
    return { estado: 'potencia_insuficiente', plan: null };
  }
  const [a, b] = tasks.map((task) => candidates(task, slots, grid, earliest, deadline));
  if (!a.candidates.length || !b.candidates.length) return { estado: 'no_cabe_en_el_periodo', plan: null };

  const forbidden = forbiddenStarts(...profiles, availableKw);
  let best;
  const evenEarlier = (x, y) => x.start < best.a.start || (x.start === best.a.start && y.start < best.b.start);
  for (const x of a.candidates) {
    if (best && x.cost + b.candidates[0].cost > best.cost + EPS) break;
    for (const y of b.candidates) {
      const cost = x.cost + y.cost;
      if (best && cost > best.cost + EPS) break;
      if (isForbidden(forbidden, (y.start - x.start) / MINUTE)) continue;
      if (!best || cost < best.cost - EPS || (Math.abs(cost - best.cost) <= EPS && evenEarlier(x, y))) best = { cost, a: x, b: y };
      break; // For this x, sorted y makes this the cheapest feasible pairing.
    }
  }
  if (!best) return { estado: 'no_hay_combinacion_factible', plan: null };
  const starts = [best.a.start, best.b.start];
  return { estado: 'ok', plan: {
    tareas: [report(tasks[0], best.a, a.evaluation), report(tasks[1], best.b, b.evaluation)],
    coste_energia_eur: Number(best.cost.toFixed(7)),
    energia_kwh: Number((a.evaluation.energy + b.evaluation.energy).toFixed(7)),
    potencia_pico_tareas_kw: peakOfPlan(profiles, starts),
    potencia_disponible_kw: availableKw,
    fin_plan: localTime(Math.max(best.a.start + a.evaluation.duration, best.b.start + b.evaluation.duration)),
  } };
}
