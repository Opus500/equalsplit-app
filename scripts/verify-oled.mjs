// Draws every gate-g2 OLED screen with the real U8g2 fonts and fails if anything overlaps or
// is cut off (firmware/host-test/test_oled.cpp). Needs a C++ compiler (see verify-firmware.mjs)
// and the U8g2 library the Arduino IDE uses; set U8G2_DIR if it is not found.
// Usage: node scripts/verify-oled.mjs [folder for the pictures]
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { findCompiler, root, run } from './lib-firmware.mjs';

const lib = [process.env.U8G2_DIR, ...['Documents', 'OneDrive/Documents'].map((d) => path.join(homedir(), d, 'Arduino/libraries/U8g2'))]
  .filter(Boolean).map((d) => path.join(d, 'src/clib')).find((d) => existsSync(path.join(d, 'u8g2.h')));
const cxx = findCompiler();
if (!lib || !cxx) {
  console.log(`NOT RUN: no ${lib ? 'C++ compiler' : 'U8g2 library'} found.`);
  process.exit(1);
}
const out = process.argv[2] ? path.resolve(process.argv[2]) : null;
if (out) mkdirSync(out, { recursive: true });
const dir = mkdtempSync(path.join(tmpdir(), 'eqoled-'));
const exe = path.join(dir, 'test_oled.exe');
const c = readdirSync(lib).filter((f) => /^(u8g2|u8x8)_.*\.c$/.test(f)).map((f) => path.join(lib, f));
const ino = process.env.OLED_INO ?? path.join(root, 'firmware/gate-g2/gate-g2.ino');
const cc = cxx.map((x) => x.replace(/^c\+\+$/, 'cc').replace(/clang\+\+$/, 'clang').replace(/g\+\+$/, 'gcc'));
try {
  const objs = [];
  const queue = [...c];
  const errs = [];
  await Promise.all(Array.from({ length: 6 }, async () => {
    for (let f; (f = queue.shift()); ) {
      const o = path.join(dir, `${path.basename(f)}.o`);
      const r = await run(cc[0], [...cc.slice(1), '-c', '-O1', '-w', '-ffunction-sections', '-fdata-sections', f, '-o', o]);
      if (r.code) errs.push(r.out); else objs.push(o);
    }
  }));
  if (errs.length) throw new Error(errs[0]);
  const r = await run(cxx[0], [...cxx.slice(1), '-std=c++17', '-O2', '-w', '-fwrapv', '-DREAL_U8G2',
    `-DINO="${path.resolve(ino).replaceAll('\\', '/')}"`, '-I', path.join(root, 'firmware/host-test/stubs'), '-I', lib,
    path.join(root, 'firmware/host-test/test_oled.cpp'), ...objs, '-Wl,--gc-sections', '-o', exe]);
  if (r.code) throw new Error(r.out);
  const t = await run(exe, out ? [out] : []);
  process.stdout.write(t.out);
  process.exitCode = t.code ? 1 : 0;
} catch (e) {
  console.log(`build failed\n${String(e.message).slice(0, 4000)}`);
  process.exitCode = 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
