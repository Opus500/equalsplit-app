// Compiles a gate sketch for this PC. Shared by verify-firmware.mjs and sim-splits.mjs.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const buildName = (ino) => /FW_BUILD "([^"]+)"/.exec(readFileSync(ino, 'utf8'))?.[1];

const works = (c) => spawnSync(c[0], [...c.slice(1), '--version'], { stdio: 'ignore' }).status === 0;
const zig = (py) => [py, '-m', 'ziglang', 'c++'];
export const findCompiler = () =>
  [process.env.EQ_CXX?.split('|'), zig('python'), zig('python3'), ['clang++'], ['g++']].filter(Boolean).find(works);

export const run = (cmd, args, env) =>
  new Promise((res) => {
    const p = spawn(cmd, args, { env: { ...process.env, ...env } });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('error', (e) => res({ code: 1, out: String(e) }));
    p.on('close', (code) => res({ code, out }));
  });

// `partner` puts another build on the second gate. Call remove() when done.
export async function buildSketch(cxx, ino, partner) {
  const isG1 = (f) => !readFileSync(f, 'utf8').includes('appArmed');
  const def = (name, f) => `-D${name}="${path.resolve(f).replaceAll('\\', '/')}"`;
  const dir = mkdtempSync(path.join(tmpdir(), 'eqfw-'));
  const exe = path.join(dir, process.platform === 'win32' ? 'test_gate.exe' : 'test_gate');
  const r = await run(cxx[0], [
    ...cxx.slice(1), '-std=c++17', '-O2', '-w', '-fwrapv',
    def('INO', ino), ...(isG1(ino) ? ['-DG1'] : []),
    ...(partner ? [def('INO_B', partner), ...(isG1(partner) ? ['-DG1_B'] : [])] : []),
    '-I', path.join(root, 'firmware/host-test/stubs'),
    path.join(root, 'firmware/host-test/test_gate.cpp'), '-o', exe,
  ]);
  const remove = () => rmSync(dir, { recursive: true, force: true });
  if (r.code !== 0) { remove(); throw new Error(`build failed\n${r.out}`); }
  return { exe, remove };
}
