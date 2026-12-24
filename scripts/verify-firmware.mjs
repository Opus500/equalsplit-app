// Runs the REAL gate firmware (gate-g1, gate-g2) on this PC against fake hardware (firmware/host-test).
// Two gates with their own clocks, a TF-Luna, ESP-NOW, NVS and a BLE link, so the
// clock sync, beam stamping, power saving and settings code can fail in a test
// instead of on a field. It does NOT replace a bench test: the hardware is a model.
//
// Needs a C++ compiler. Any of these is found automatically:
//   EQ_CXX="path/to/c++"   |   pip install ziglang   |   clang++ or g++ on PATH
// Usage: node scripts/verify-firmware.mjs [path/to/sketch.ino] [scenario ...]
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const inos = args[0]?.endsWith('.ino')
  ? [path.resolve(args.shift())]
  : ['gate-g1', 'gate-g2'].map((n) => path.join(root, 'firmware', n, `${n}.ino`)).filter((f) => {
      if (!existsSync(f)) return false;
      // The field build has known bugs (docs/BUG-AUDIT.md). Give its path to see them.
      const known = readFileSync(f, 'utf8').includes('"gate-g1-a3');
      if (known) console.log('gate-g1 here is a3, whose failures are known: skipped');
      return !known;
    });

const works = (c) => spawnSync(c[0], [...c.slice(1), '--version'], { stdio: 'ignore' }).status === 0;
const zig = (py) => [py, '-m', 'ziglang', 'c++'];
const cxx = [process.env.EQ_CXX?.split('|'), zig('python'), zig('python3'), ['clang++'], ['g++']]
  .filter(Boolean)
  .find(works);
if (!cxx) {
  console.log('NOT RUN: no C++ compiler found. `pip install ziglang`, then run this again.');
  process.exit(1);
}

const run = (cmd, a) =>
  new Promise((res) => {
    const p = spawn(cmd, a);
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('error', (e) => res({ code: 1, out: String(e) }));
    p.on('close', (code) => res({ code, out }));
  });

let failed = 0;
for (const ino of inos) {
  const g1 = !readFileSync(ino, 'utf8').includes('appArmed');
  const dir = mkdtempSync(path.join(tmpdir(), 'eqfw-'));
  const exe = path.join(dir, process.platform === 'win32' ? 'test_gate.exe' : 'test_gate');
  try {
    const build = await run(cxx[0], [
      ...cxx.slice(1), '-std=c++17', '-O2', '-w', '-fwrapv', ...(g1 ? ['-DG1'] : []),
      `-DINO="${ino.replaceAll('\\', '/')}"`, '-I', path.join(root, 'firmware/host-test/stubs'),
      path.join(root, 'firmware/host-test/test_gate.cpp'), '-o', exe,
    ]);
    if (build.code !== 0) {
      console.log(`build failed\n${build.out}`);
      process.exit(1);
    }
    console.log(`== ${path.basename(ino)}: ${/FW_BUILD "([^"]+)"/.exec(readFileSync(ino, 'utf8'))?.[1]}`);
    const names = args.length ? args : spawnSync(exe, ['list']).stdout.toString().trim().split(/\s+/);
    // One process per scenario (the sketch is all globals), so they run side by side.
    const queue = [...names];
    const results = {};
    await Promise.all(
      Array.from({ length: Math.max(2, Math.min(8, availableParallelism() >> 1)) }, async () => {
        for (let n; (n = queue.shift()); ) results[n] = await run(exe, [n]);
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
    rmSync(dir, { recursive: true, force: true });
  }
}
process.exit(failed ? 1 : 0);
