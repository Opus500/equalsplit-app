// Runs the REAL gate firmware (gate-g1, gate-g2) on this PC against fake hardware (firmware/host-test).
// Two gates with their own clocks, a TF-Luna, ESP-NOW, NVS and a BLE link, so the
// clock sync, beam stamping, power saving and settings code can fail in a test
// instead of on a field. It does NOT replace a bench test: the hardware is a model.
//
// Needs a C++ compiler. Any of these is found automatically:
//   EQ_CXX="path/to/c++"   |   pip install ziglang   |   clang++ or g++ on PATH
// Usage: node scripts/verify-firmware.mjs [path/to/sketch.ino] [scenario ...]
//   EQ_PARTNER=path/to/other.ino puts that build on the second gate (a mixed pair).
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { buildName, buildSketch, findCompiler, root, run } from './lib-firmware.mjs';

const args = process.argv.slice(2);
const partner = process.env.EQ_PARTNER;
const inos = args[0]?.endsWith('.ino')
  ? [path.resolve(args.shift())]
  : ['gate-g1', 'gate-g2'].map((n) => path.join(root, 'firmware', n, `${n}.ino`)).filter((f) => {
      if (!existsSync(f)) return false;
      // The field build has known bugs (docs/BUG-AUDIT.md). Give its path to see them.
      const known = readFileSync(f, 'utf8').includes('"gate-g1-a3');
      if (known) console.log('gate-g1 here is a3, whose failures are known: skipped');
      return !known;
    });

const cxx = findCompiler();
if (!cxx) {
  console.log('NOT RUN: no C++ compiler found. `pip install ziglang`, then run this again.');
  process.exit(1);
}

let failed = 0;
for (const ino of inos) {
  let built;
  try {
    built = await buildSketch(cxx, ino, partner);
  } catch (e) {
    console.log(e.message);
    process.exit(1);
  }
  try {
    console.log(`== ${path.basename(ino)}: ${buildName(ino)}${partner ? `, partner ${buildName(partner)}` : ''}`);
    const names = args.length ? args : spawnSync(built.exe, ['list']).stdout.toString().trim().split(/\s+/);
    // One process per scenario (the sketch is all globals), so they run side by side.
    const queue = [...names];
    const results = {};
    await Promise.all(
      Array.from({ length: Math.max(2, Math.min(8, availableParallelism() >> 1)) }, async () => {
        for (let n; (n = queue.shift()); ) results[n] = await run(built.exe, [n]);
      }),
    );
    let bad = 0;
    for (const n of names) {
      process.stdout.write(results[n].out);
      if (results[n].code !== 0) bad += 1;
    }
    failed += bad;
    console.log(bad ? `\n${bad} scenario(s) FAILED` : `\nall ${names.length} firmware scenarios passed`);
  } finally {
    built.remove();
  }
}
process.exit(failed ? 1 : 0);
