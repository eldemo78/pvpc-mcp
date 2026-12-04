import test from 'node:test';
import assert from 'node:assert/strict';
import { optimizePair } from '../src/joint.mjs';
import { compareWindow, evProfile, makeWindowEvaluator, optimizeWindow, HOUR, MINUTE } from '../src/pvpc.mjs';

const at = Date.parse('2026-12-04T17:00:00+01:00');
const hours = (values) => values.map((euroKwh, i) => ({ start: at + HOUR * i, end: at + HOUR * (i + 1), euroKwh }));
const minute = (n) => at + MINUTE * n;

test('exact energy, partial charging minute, negative prices and baseline', () => {
  const phases = evProfile(1.025, 3);
  assert.deepEqual(phases.map(p => p.minutes), [20, 1]);
  const slots = hours([0.6, -0.5, 0.2]);
  const ev = makeWindowEvaluator(slots, phases);
  assert.equal(ev.duration, 21 * MINUTE);
  assert.equal(ev.energy, 1.025);
  const best = optimizeWindow(slots, at, at + 3 * HOUR, phases);
  assert.equal(best.inicio.slice(11, 16), '18:00');
  const compare = compareWindow(ev, minute(40), at, minute(180), best, true);
  assert.equal(compare.franja.coste_energia_eur, 0.5875);
  assert.equal(compare.ahorro_energia_eur, 1.1);
  assert.equal(compareWindow(ev, minute(165), at, minute(180), best, true).estado, 'fuera_de_la_ventana');
  const gap = makeWindowEvaluator([slots[0], slots[2]], [{ minutes: 120, kw: 1 }]);
  assert.equal(compareWindow(gap, at, at, minute(180), null, true).estado, 'sin_datos_suficientes');
});

test('joint plan respects peaks rather than averages, allows touching, and cannot use absent slots', () => {
  const tasks = [
    { name: 'lavadora', phases: [{ minutes: 30, kw: 2, peakKw: 3 }] },
    { name: 'coche', phases: [{ minutes: 30, kw: 3.7 }] },
  ];
  const base = { tasks, earliest: at, deadline: minute(120), availableKw: 5.5, step: 15 };
  const out = optimizePair(hours([0, 0.4]), base);
  assert.equal(out.estado, 'ok');
  assert.equal(out.plan.tareas[0].inicio.slice(11, 16), '17:00');
  assert.equal(out.plan.tareas[1].inicio.slice(11, 16), '17:30');
  assert.equal(out.plan.potencia_pico_tareas_kw, 3.7);
  assert.equal(out.plan.coste_energia_eur, 0);
  assert.equal(optimizePair(hours([0]), { ...base, deadline: minute(45) }).estado, 'no_hay_combinacion_factible');
  assert.equal(optimizePair(hours([0]), { ...base, availableKw: 3.5 }).estado, 'potencia_insuficiente');
  assert.equal(optimizePair(hours([0]), { ...base, tasks: [tasks[0], { ...tasks[1], earliest: minute(60) }] }).estado, 'no_cabe_en_el_periodo');
  const overlap = optimizePair(hours([0, 0.4]), { ...base, availableKw: 6.7 });
  assert.equal(overlap.plan.potencia_pico_tareas_kw, 6.7);
  assert.equal(overlap.plan.tareas[1].inicio.slice(11, 16), '17:00');
});

function bruteForce(slots, tasks, availableKw, horizon, step) {
  function rawOption(job, start) {
    if (start < (job.earliest ?? at)) return null;
    const load = new Map();
    let t = start, cost = 0;
    for (const phase of job.phases) for (let i = 0; i < phase.minutes; i++, t += MINUTE) {
      const row = slots.find(s => s.start <= t && t < s.end);
      if (!row || t >= (job.deadline ?? at + horizon * MINUTE) || t >= minute(horizon)) return null;
      load.set(t, phase.peakKw ?? phase.kw);
      cost += phase.kw * row.euroKwh / 60;
    }
    return { load, cost };
  }
  let best = Infinity;
  for (let i = 0; i < horizon; i += step) for (let j = 0; j < horizon; j += step) {
    const a = rawOption(tasks[0], minute(i)), b = rawOption(tasks[1], minute(j));
    if (!a || !b) continue;
    if ([...new Set([...a.load.keys(), ...b.load.keys()])].some(t => (a.load.get(t) ?? 0) + (b.load.get(t) ?? 0) > availableKw + 1e-9)) continue;
    best = Math.min(best, a.cost + b.cost);
  }
  return best;
}

test('joint optimizer matches an independent minute-level oracle with varied windows, peaks and gaps', () => {
  let seed = 93743;
  function next(n) { seed = (seed * 1664525 + 1013904223) >>> 0; return seed % n; }
  for (let k = 0; k < 48; k++) {
    const profile = () => [{ minutes: 1 + next(44), kw: 1 + next(3), peakKw: 4 }, { minutes: 1 + next(30), kw: next(3) }];
    const tasks = [{ name: 'a', phases: profile(), earliest: minute(next(45)) },
      { name: 'b', phases: profile(), deadline: minute(90 + next(91)) }];
    const slots = hours(Array.from({ length: 3 }, () => (next(100) - 25) / 100)).filter((_, i) => i !== 1 || k % 4 !== 0);
    const availableKw = 3 + next(6), step = k % 3 ? 15 : 30;
    const reference = bruteForce(slots, tasks, availableKw, 180, step);
    const actual = optimizePair(slots, { earliest: at, deadline: minute(180), step, tasks, availableKw });
    if (reference === Infinity) assert.equal(actual.plan, null, `case ${k}`);
    else assert(Math.abs(actual.plan.coste_energia_eur - reference) < 1e-7, `case ${k}`);
  }
});

test('joint ties choose the earliest feasible starts, even across a 25-hour day', () => {
  const beginning = Date.UTC(2026, 9, 24, 22);
  const slots = Array.from({ length: 49 }, (_, i) => ({
    start: beginning + i * HOUR, end: beginning + (i + 1) * HOUR, euroKwh: 0.21,
  }));
  const tasks = [
    { name: 'A', phases: Array.from({ length: 8 }, (_, i) => ({ minutes: 20 + i, kw: 2 + i % 2, peakKw: 3.1 })) },
    { name: 'B', phases: Array.from({ length: 8 }, (_, i) => ({ minutes: 30 - i, kw: 2.1, peakKw: 3.1 })) },
  ];
  const out = optimizePair(slots, { earliest: beginning, deadline: beginning + 49 * HOUR, step: 15, tasks, availableKw: 5.5 });
  assert.equal(out.plan.tareas[0].inicio, '2026-10-25T00:00:00+02:00');
  assert.equal(out.plan.tareas[1].inicio, '2026-10-25T02:15:00+01:00');
  assert.equal(out.plan.potencia_pico_tareas_kw, 3.1);
});
