import { daySummary, localDate, makeArchiveReader } from '../src/pvpc.mjs';

const date = process.argv[2] ?? localDate(Date.now());
try {
  const { horas, ...summary } = daySummary(await makeArchiveReader()(date));
  console.log(JSON.stringify({ date, intervalos: horas.length, ...summary }, null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
