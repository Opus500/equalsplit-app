// How far out are the splits? Not a pass/fail test: it measures one or more builds over
// every gate setup, each with several random draws of the hardware figures nobody has
// measured (docs/TIMING-CHECK.md lists them and why these ranges).
// Usage: node scripts/sim-splits.mjs [--draws 6] [--standalone] [RUN_S=0.4 ...] sketch.ino [sketch2.ino ...]
//   NAME=value fixes one of the drawn figures below (or LUNA_100=1: a sensor stuck at 100 Hz).
import { availableParallelism } from 'node:os';
import { buildName, buildSketch, findCompiler, run } from './lib-firmware.mjs';

const args = process.argv.slice(2);
const flag = (f) => { const i = args.indexOf(f); return i < 0 ? undefined : args.splice(i, 1) && true; };
const di = args.indexOf('--draws');
const draws = di < 0 ? 6 : Number(args.splice(di, 2)[1]);
const standalone = flag('--standalone');
const fixed = Object.fromEntries(args.filter((a) => /^[A-Z0-9_]+=/.test(a)).map((a) => args.splice(args.indexOf(a), 1)[0].split('=')));
const cxx = findCompiler();
if (!cxx || !args.length) { console.log(cxx ? 'give at least one sketch' : 'NOT RUN: no C++ compiler found'); process.exit(1); }

let seed = 12345;
const rnd = () => ((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) / 0x7fffffff);
const between = (lo, hi) => lo + (hi - lo) * rnd();
const draw = (i) => ({
  SEED: i + 1, DRAW_US: between(200, 3000), I2C_GAP_US: between(5, 150), RADIO_US: between(20, 300),
  NOTIFY_US: between(20, 300), LOOP_US: between(20, 250), XTAL_PPM: 20, LUNA_PPM: between(0, 20000),
  LATE_P: between(0, 0.2), LATE_US: between(0, 20000), LOSS: between(0, 0.1), RUN_S: between(0.8, 5), GAP_S: between(2, 9),
});
const sets = Array.from({ length: draws }, (_, i) => draw(i));
const setups = [];
if (standalone) for (const B1 of ['S', 'F']) for (const MASTER of ['S', 'F']) setups.push({ DISPLAY_ON: 'SF', MASTER, PHONE: '-', B1 });
else for (const DISPLAY_ON of ['SF', 'S', 'F', '-']) for (const MASTER of ['S', 'F']) for (const PHONE of ['S', 'F']) setups.push({ DISPLAY_ON, MASTER, PHONE });

const where = { SF: 'both', S: 'start', F: 'finish', '-': 'none' };
for (const ino of args) {
  const built = await buildSketch(cxx, ino);
  const jobs = setups.flatMap((s) => sets.map((d, i) => ({ s, d, i })));
  const out = new Map(setups.map((s) => [s, []]));
  let missing = 0;
  await Promise.all(Array.from({ length: Math.max(2, Math.min(10, availableParallelism() - 4)) }, async () => {
    for (let j; (j = jobs.shift()); ) {
      const r = await run(built.exe, ['splits'], { ...j.s, ...j.d, ...fixed, RUNS: 40 });
      const e = (/^E(.*)$/m.exec(r.out)?.[1] ?? '').trim().split(/\s+/).filter(Boolean).map(Number);
      missing += 40 - e.length;
      out.get(j.s)[j.i] = e;
    }
  }));
  built.remove();
  console.log(`\n${buildName(ino)}: ${draws} draws x 40 splits per setup${missing ? `, ${missing} splits not reported` : ''}`);
  console.log(`display  keeps time  ${standalone ? 'B1 on ' : 'phone '}  >5 ms out (range over draws)  >8 ms   mean   spread(sd)  95% within  worst`);
  for (const s of setups) {
    const all = out.get(s).flat();
    const share = (e) => (100 * e.filter((x) => Math.abs(x) > 5).length) / (e.length || 1);
    const per = out.get(s).map(share);
    const mean = all.reduce((a, b) => a + b, 0) / all.length;
    const sd = Math.sqrt(all.reduce((a, b) => a + (b - mean) ** 2, 0) / all.length);
    const abs = all.map(Math.abs).sort((a, b) => a - b);
    const w = (x) => (x === 'S' ? 'start ' : 'finish');
    console.log(`${where[s.DISPLAY_ON].padEnd(8)} ${w(s.MASTER).padEnd(11)} ${w(standalone ? s.B1 : s.PHONE)}  ${share(all).toFixed(1).padStart(5)}%  (${Math.min(...per).toFixed(0)}-${Math.max(...per).toFixed(0)}%)`.padEnd(56)
      + `${((100 * all.filter((x) => Math.abs(x) > 8).length) / all.length).toFixed(1).padStart(5)}% `
      + `${mean.toFixed(2).padStart(6)}  ${sd.toFixed(2).padStart(6)}  ${abs[Math.floor(abs.length * 0.95)].toFixed(1).padStart(9)}  ${abs.at(-1).toFixed(1).padStart(6)}`);
  }
}
