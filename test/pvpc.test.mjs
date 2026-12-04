import test from 'node:test';
import assert from 'node:assert/strict';
import {
  dateAdd, daySummary, HOUR, localTime, madridMidnight, makeArchiveReader,
  optimizeWindow, parseArchive, UnavailablePrice,
} from '../src/pvpc.mjs';

import { sample } from './fixtures.mjs';

test('official autumn 25 ordinal periods and spring missing hour map to real Madrid time', () => {
  const october = parseArchive(sample('2026-10-25'), '2026-10-25');
  assert.equal(october.length, 25);
  assert.match(localTime(october[2].start), /02:00:00\+02:00$/);
  assert.match(localTime(october[3].start), /02:00:00\+01:00$/);
  const march = parseArchive(sample('2026-03-29'), '2026-03-29');
  assert.equal(march.length, 23);
  assert.match(localTime(march[1].end), /03:00:00\+02:00$/);
  assert.equal(march[1].end - march[1].start, HOUR);
});

test('accepts zero and negative prices, converts MWh to kWh and keeps ties', () => {
  const date = '2026-12-04';
  const slots = parseArchive(sample(date, [0, -26.32, 113, -26.32]), date);
  const summary = daySummary(slots);
  assert.equal(slots[0].euroKwh, 0);
  assert.equal(summary.mas_baratas.length, 2);
  assert.equal(summary.mas_baratas[0].eur_kwh, -0.02632);
  assert.equal(summary.mas_cara.eur_kwh, 0.113);
});

test('omitted prices, archive gaps and wrong dates cannot become cheap zeroes', () => {
  const date = '2026-12-04';
  assert.throws(() => parseArchive({ message: 'No values for specified archive' }, date),
    (error) => error instanceof UnavailablePrice && error.status === 'no_publicado');
  assert.throws(() => parseArchive({}, date),
    (error) => error.status === 'datos_incompletos');
  const data = sample(date);
  data.PVPC[1].PCB = '';
  assert.throws(() => parseArchive(data, date), (error) => error.status === 'datos_incompletos');
  assert.throws(() => parseArchive(sample('2026-12-03'), date), (error) => error.status === 'datos_incompletos');
  assert.throws(() => dateAdd('2026-02-31', 0), /inválida/);
});

test('reader retains only complete official data, coalesces, does not cache not-published', async () => {
  const date = '2026-12-05';
  let requests = 0;
  let time = 0;
  const read = makeArchiveReader(async () => {
    requests += 1;
    return Response.json(requests === 1 ? { message: 'No values for specified archive' } : sample(date));
  }, () => time);
  const both = await Promise.allSettled([read(date), read(date)]);
  assert(both.every((p) => p.reason?.status === 'no_publicado'));
  assert.equal(requests, 1);
  assert.equal((await read(date)).length, 24);
  await read(date);
  assert.equal(requests, 2);
  time += 11 * 60 * 1000;
  await read(date);
  assert.equal(requests, 3);
});

const mockSlots = (start, prices) => prices.map((euroKwh, i) => ({
  start: start + i * HOUR, end: start + (i + 1) * HOUR, euroKwh,
}));

test('five hours of constant load optimize the whole window, not the cheapest hour', () => {
  const start = madridMidnight('2026-12-04');
  const values = [0.01, 0.5, 0.5, 0.08, 0.08, 0.08, 0.08, 0.08];
  const result = optimizeWindow(mockSlots(start, values), start, start + values.length * HOUR, [{ minutes: 300, kw: 1.5 }]);
  assert.match(result.inicio, /T03:00:00/);
  assert.equal(result.energia_kwh, 7.5);
  assert.equal(result.coste_energia_eur, 0.6);
});

test('phases with different power can start within an hour', () => {
  const start = madridMidnight('2026-12-04');
  const slots = mockSlots(start, [1, 0.02, 0.9]);
  const result = optimizeWindow(slots, start, start + 3 * HOUR,
    [{ minutes: 45, kw: 0.1 }, { minutes: 45, kw: 4 }]);
  assert.match(result.inicio, /T00:30:00/);
  assert.match(result.fin, /T02:00:00/);
  assert.equal(result.coste_energia_eur, 0.1105);
});

test('search crosses midnight only with complete official coverage', () => {
  const start = madridMidnight('2026-12-04') + 23 * HOUR;
  const first = mockSlots(start, [0.03]);
  assert.equal(optimizeWindow(first, start, start + 2 * HOUR, [{ minutes: 120, kw: 1 }]), null);
  const both = [...first, ...mockSlots(start + HOUR, [0.04])];
  const result = optimizeWindow(both, start, start + 2 * HOUR, [{ minutes: 120, kw: 1 }], false);
  assert.match(result.inicio, /2026-12-04T23/);
  assert.match(result.fin, /2026-12-05T01/);
  assert.equal(result.coste_energia_eur, undefined);
});
