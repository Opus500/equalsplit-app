// Many independent gate sets in one place, running reps at the same time, on the real
// firmware (firmware/host-test/test_sets.cpp). Not a bench test: the radio is a model, and
// the chip's Bluetooth/Wi-Fi sharing and the sensors' light are not modelled at all.
//
// Usage: node scripts/sim-sets.mjs [--sets 1,4,6,8] [--seeds 5] [--secs 300] [--quick] [--buttons] sets1to3.ino [set4up.ino]
//   sets1to3.ino is what the gates already out there run; set4up.ino defaults to the same file.
//   SET_MAX=12 in the environment builds set4up.ino for more sets than it ships with (12 at most here).
//   --buttons: no phones; runs start with button 1, and the time shown, the beeps and the battery
//   levels on both gates are checked instead. Beeps and batteries only on gate-g2.
// Exits 1 on a wrong time, another set's crossing, or a gate mistaken for a set-mate.
// Missed reps are reported, not failed: with packets lost, some are expected.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import path from 'node:path';
import { findCompiler, root, run } from './lib-firmware.mjs';

const args = process.argv.slice(2);
const opt = (f, d) => { const i = args.indexOf(f); return i < 0 ? d : args.splice(i, 2)[1]; };
const flag = (f) => { const i = args.indexOf(f); return i >= 0 && args.splice(i, 1).length > 0; };
const counts = opt('--sets', '1,4,6,8').split(',').map(Number);
const seeds = Number(opt('--seeds', 5));
const secs = Number(opt('--secs', 300));
const quick = flag('--quick');
const buttons = flag('--buttons');
const [inoA, inoB = inoA] = args;
const cxx = findCompiler();
if (!cxx || !inoA) { console.log(cxx ? 'give the sketch Sets 1-3 run' : 'NOT RUN: no C++ compiler found'); process.exit(1); }

// "half unheard": half the time a sender does not notice another gate is already sending
//        name                                      leak loss burst hidden together
const CASES = [
  ['nothing lost',                                    0,  0,   0,   0,  0],
  ['every gate hears every channel',                  1,  0,   0,   0,  0],
  ['+ 10% of packets lost',                           1, .1,   0,   0,  0],
  ['+ 30% of packets lost',                           1, .3,   0,   0,  0],
  ['+ deaf 10% of the time, in blackouts',            1,  0,  .1,   0,  0],
  ['+ all sets cross within 0.1 s, half unheard',     1,  0,   0,  .5, .1],
  ['+ all sets cross at the same instant, half unheard', 1, 0, 0, .5, 1e-6],
].filter((_, i) => !quick || i === 1 || i === 2);

const dir = mkdtempSync(path.join(tmpdir(), 'eqsets-'));
const exe = path.join(dir, 'test_sets.exe');
const def = (n, f) => `-D${n}="${path.resolve(f).replaceAll('\\', '/')}"`;
const isG1 = (f) => !readFileSync(f, 'utf8').includes('appArmed');
let failed = 0;
try {
  const b = await run(cxx[0], [...cxx.slice(1), '-std=c++17', '-O2', '-w', '-fwrapv',
    def('INO_A', inoA), def('INO_B', inoB), ...(isG1(inoA) ? ['-DG1_A'] : []), ...(isG1(inoB) ? ['-DG1_B'] : []),
    ...(process.env.SET_MAX ? [`-DSET_MAX=${process.env.SET_MAX}`] : []),
    '-I', path.join(root, 'firmware/host-test/stubs'), path.join(root, 'firmware/host-test/test_sets.cpp'), '-o', exe]);
  if (b.code !== 0) throw new Error(`build failed\n${b.out}`);
  const jobs = [];
  for (const n of counts) for (const c of CASES) for (let s = 1; s <= seeds; s++) jobs.push({ n, c, s });
  const queue = [...jobs].sort((x, y) => y.n - x.n);       // longest first
  await Promise.all(Array.from({ length: Math.max(2, Math.min(9, availableParallelism() - 3)) }, async () => {
    for (let j; (j = queue.shift()); ) {
      const r = await run(exe, [j.n, ...j.c.slice(1), j.s, secs, ...(buttons ? ['buttons'] : [])].map(String));
      const lines = r.out.trim().split('\n');           // JSON last; before it, what was wrong
      j.said = lines.slice(0, -1);
      try { j.r = JSON.parse(lines.at(-1)); } catch { throw new Error(`${j.n} sets, ${j.c[0]}, seed ${j.s}: ${r.out || r.code}`); }
    }
  }));
  const { a, b: bb } = jobs[0].r;
  console.log(`Sets 1-3: ${a}\nSet 4 up: ${bb}\n${seeds} runs of ${secs} s per line\n`);
  console.log(`${'sets'.padEnd(5)}${'conditions'.padEnd(53)}  reps  right  wrong  missed          foreign  strangers  worst error  busiest channel  collisions`);
  for (const n of counts) for (const c of CASES) {
    const rs = jobs.filter((j) => j.n === n && j.c === c).map((j) => j.r);
    const sum = (k) => rs.reduce((t, r) => t + r[k], 0);
    const max = (k) => Math.max(...rs.map((r) => r[k]));
    for (const j of jobs) if (j.n === n && j.c === c) for (const l of j.said) console.log(`  seed ${j.s}: ${l}`);
    const bad = sum('wrong') + sum('foreign') + sum('strangers') + sum('noId') + (buttons ? sum('batt') + (c[2] || c[3] || c[5] ? 0 : sum('beeps') + sum('blank')) : 0);
    if (bad) failed++;
    console.log(`${String(n).padEnd(5)}${c[0].padEnd(53)}${String(sum('reps')).padStart(6)}${String(sum('right')).padStart(7)}${String(sum('wrong')).padStart(7)}${String(sum('none')).padStart(8)} (${((100 * sum('none')) / sum('reps')).toFixed(1).padStart(4)}%)${String(sum('foreign')).padStart(9)}${String(sum('strangers')).padStart(11)}${max('max').toFixed(1).padStart(10)} ms${max('air').toFixed(2).padStart(15)}%${String(sum('collided')).padStart(12)}${buttons ? `  of the missed, not armed in time ${sum('unarmed')};  beeps off ${sum('beeps')}, batteries wrong ${sum('batt')} not shown ${sum('blank')}` : ''}${bad ? '  FAIL' : ''}${sum('noId') ? ` (${sum('noId')} without ids)` : ''}`);
  }
} finally {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* never hide the real error */ }
}
process.exit(failed ? 1 : 0);
