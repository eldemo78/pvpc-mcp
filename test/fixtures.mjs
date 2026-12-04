import { dateAdd, HOUR, madridMidnight } from '../src/pvpc.mjs';

export function sample(date, values = []) {
  const count = (madridMidnight(dateAdd(date, 1)) - madridMidnight(date)) / HOUR;
  const [year, month, day] = date.split('-');
  return { PVPC: Array.from({ length: count }, (_, i) => {
    const n = count === 23 && i >= 2 ? i + 1 : i;
    return {
      Dia: `${day}/${month}/${year}`,
      Hora: `${String(n).padStart(2, '0')}-${String(n + 1).padStart(2, '0')}`,
      PCB: String(values[i] ?? 100).replace('.', ','),
    };
  }) };
}
