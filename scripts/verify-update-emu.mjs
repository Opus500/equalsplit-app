// Updates from the phone on Espressif's ESP32 emulator: the real update code
// (firmware/gate-g2/gate_update.h), the real bootloader and its rollback, and real signatures, with
// the protocol of the bench tool. Complements verify-firmware.mjs, where flash and bootloader are
// models. Not covered: Bluetooth, the radio, and how fast a real flash chip is.
//
// Needs, and says NOT RUN without them: Arduino IDE 2 with the esp32 core (or EQ_ARDUINO_CLI), and
// EQ_QEMU=path/to/qemu-system-xtensa(.exe) from https://github.com/espressif/qemu/releases
// Usage: node scripts/verify-update-emu.mjs [scenario ...]      EQ_EMU_DIR keeps the builds there
import { execFile, spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { root } from './lib-firmware.mjs';
import { rawPublic } from './gate-key.mjs';
import { pack } from './gate-sign.mjs';

const exec = promisify(execFile);
const cli = process.env.EQ_ARDUINO_CLI ?? [
  path.join(homedir(), 'AppData/Local/Programs/Arduino IDE/resources/app/lib/backend/resources/arduino-cli.exe'),
  '/Applications/Arduino IDE.app/Contents/Resources/app/lib/backend/resources/arduino-cli',
].find(existsSync);
const qemu = process.env.EQ_QEMU;
if (!cli || !qemu || !existsSync(qemu)) {
  console.log('NOT RUN: needs the Arduino IDE and EQ_QEMU (see the top of this file)');
  process.exit(0);
}
const keep = process.env.EQ_EMU_DIR;
const dir = keep ?? mkdtempSync(path.join(tmpdir(), 'eqemu-'));
const fqbn = 'esp32:esp32:esp32:PartitionScheme=min_spiffs,FlashMode=dio';   // the emulator has no QIO
try {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pub = rawPublic(privateKey);
  const sk = path.join(dir, 'emu-test');
  mkdirSync(sk, { recursive: true });
  cpSync(path.join(root, 'firmware/emu-test/emu-test.ino'), path.join(sk, 'emu-test.ino'));
  for (const f of ['gate_update.h', 'partitions.csv']) cpSync(path.join(root, 'firmware/gate-g2', f), path.join(sk, f));
  writeFileSync(path.join(sk, 'update_key.h'), `static const uint8_t UPD_KEYS[][65] = {{${[...pub].join(',')}}};\n`);
  await exec(cli, ['compile', '--fqbn', fqbn, '--build-path', path.join(dir, 'out'), sk], { maxBuffer: 1e8 });
  const a = readFileSync(path.join(dir, 'out/emu-test.ino.bin'));
  cpSync(path.join(dir, 'out/emu-test.ino.merged.bin'), path.join(dir, 'first.bin'));
  // A variant is the same program with its name changed, and its two checksums put right: one
  // byte, the XOR of everything, then the SHA-256 of the file.
  for (const n of ['a', 'b', 'crash', 'hang', 'sick', 'later']) {
    const b = Buffer.from(a), from = Buffer.from('emu-a____'), to = Buffer.from(`emu-${n.padEnd(5, '_')}`);
    let seen = 0;
    for (let at = b.indexOf(from); at >= 0; at = b.indexOf(from, at + 1)) {
      seen += 1;
      for (let i = 0; i < to.length; i += 1) { b[b.length - 33] ^= b[at + i] ^ to[i]; b[at + i] = to[i]; }
      if (n === 'a') at += 1;
    }
    if (!seen) throw new Error('the name is not in the program');
    createHash('sha256').update(b.subarray(0, -32)).digest().copy(b, b.length - 32);
    writeFileSync(path.join(dir, `${n}.eqfw`), pack(b, privateKey, [pub]).file);
  }
  // the same program, signed by somebody else
  const other = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey;
  const forged = Buffer.from(pack(a, privateKey, [pub]).file);
  sign('sha256', forged.subarray(8, 84), { key: other, dsaEncoding: 'ieee-p1363' }).copy(forged, 84);
  writeFileSync(path.join(dir, 'other-key.eqfw'), forged);
  console.log(`== emulator: ${a.length} byte test program, real bootloader`);
  const r = spawnSync(process.platform === 'win32' ? 'python' : 'python3', [path.join(root, 'firmware/emu-test/run.py'), qemu, dir, ...process.argv.slice(2)], { stdio: 'inherit' });
  console.log(r.status ? '\nUPDATE TEST FAILED' : '\nall update scenarios passed on the emulator');
  process.exitCode = r.status ? 1 : 0;
} catch (e) {
  console.log(`FAIL  ${(e.stdout ?? '').slice(-1500)}${e.stderr || e.stack || e}`);
  process.exitCode = 1;
} finally {
  if (!keep) rmSync(dir, { recursive: true, force: true });
}
