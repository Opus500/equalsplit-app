// Turns a compiled gate-g2 into a signed update file.
//   node scripts/gate-sign.mjs C:\dev\g2-b17\gate-g2.ino.bin [out.eqfw]
// The version, board and name are read from the program itself. It will not sign a program that
// could not be updated again: one without the update code, or that knows none of our keys.
// The file: "EQFW0001", the 76-byte description, its 64-byte signature, the program.
import { createHash, createPublicKey, sign, verify } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { headerKeys, keyNumber, openKey, rawPublic } from './gate-key.mjs';

const TAG = Buffer.from('EQ-UPDATE-MARK-v1\0\0\0');
export const HALF = 0x1e0000;

export function describe(image, keys) {
  if (image[0] !== 0xe9) throw new Error('This is not a compiled program (gate-g2.ino.bin). Not gate-g2.ino.merged.bin or .elf either.');
  if (image.length > HALF) throw new Error(`Too big: ${image.length} bytes, and half the memory is ${HALF}.`);
  if (createHash('sha256').update(image.subarray(0, -32)).digest().compare(image.subarray(-32)) !== 0) throw new Error('The program is damaged: its own checksum is wrong. Compile it again.');
  const at = image.indexOf(TAG);
  if (at < 0 || image.indexOf(TAG, at + 1) >= 0) throw new Error('This build cannot take updates from the phone, so a gate that got it could never be updated again. Not signed.');
  if (!keys.length || !keys.some((k) => image.includes(k))) throw new Error('This build does not know our key, so a gate that got it could never be updated again. Not signed.');
  const board = image[at + 20], fw = image[at + 21];
  const name = image.subarray(at + 22, at + 84).toString('latin1').split('\0')[0].split(' ')[0];
  if (!name || name.length > 31) throw new Error(`The first word of FW_BUILD must be 1 to 31 characters: "${name}"`);
  const d = Buffer.alloc(76);
  d.write('EQU1', 0, 'latin1'); d[4] = board; d[5] = fw;
  d.writeUInt32LE(image.length, 8);
  createHash('sha256').update(image).digest().copy(d, 12);
  d.write(name, 44, 'latin1');
  return { d, board, fw, name };
}
export function pack(image, key, keys) {
  const about = describe(image, keys);
  const raw = rawPublic(key);
  if (!keys.some((k) => k.equals(raw))) throw new Error(`The gates do not have this key (${keyNumber(raw)}).`);
  const sig = sign('sha256', about.d, { key, dsaEncoding: 'ieee-p1363' });
  if (!verify('sha256', about.d, { key: createPublicKey(key), dsaEncoding: 'ieee-p1363' }, sig)) throw new Error('The signature does not check.');
  return { ...about, file: Buffer.concat([Buffer.from('EQFW0001'), about.d, sig, image]) };
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [bin, out] = process.argv.slice(2);
  try {
    if (!bin) throw new Error('node scripts/gate-sign.mjs gate-g2.ino.bin [out.eqfw]');
    const keys = headerKeys(), image = readFileSync(bin);
    describe(image, keys);                                    // before asking for the password
    const r = pack(image, await openKey(), keys);
    const to = out ?? path.join(path.dirname(path.resolve(bin)), `${r.name}.eqfw`);
    writeFileSync(to, r.file);
    console.log(`Signed ${r.name} (version number ${r.fw}), ${image.length} bytes.\n${to}`);
  } catch (e) { console.error(e.message); process.exitCode = 1; }
}
