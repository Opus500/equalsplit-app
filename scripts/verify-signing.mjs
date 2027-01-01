// The signing key and the signed update file, with throwaway keys in a temporary folder.
// Never touches the real key. Usage: node scripts/verify-signing.mjs
import { spawnSync } from 'node:child_process';
import { createHash, createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { headerKeys, rawPublic } from './gate-key.mjs';
import { HALF, describe, pack } from './gate-sign.mjs';

let fails = 0;
const check = (what, ok, more = '') => { console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${what}${ok ? '' : ` ${more}`}`); if (!ok) fails += 1; };
const throws = (f, words) => { try { f(); return false; } catch (e) { return e.message.includes(words); } };
const dir = mkdtempSync(path.join(tmpdir(), 'eqkey-'));
const file = path.join(dir, 'home', 'key.pem');
const head = path.join(dir, 'update_key.h');
const password = 'five unrelated words in here';
const tool = (args, env = {}) => {
  const r = spawnSync(process.execPath, ['scripts/gate-key.mjs', ...args], { encoding: 'utf8', env: { ...process.env, EQ_KEY_FILE: file, EQ_KEY_HEADER: head, EQ_KEY_PASS: password, ...env } });
  return { ok: r.status === 0, out: r.stdout + r.stderr };
};
try {
  check('a short password makes nothing', !tool(['new'], { EQ_KEY_PASS: 'short' }).ok && !existsSync(file) && !existsSync(head));
  const made = tool(['new']);
  check('a key is made', made.ok && existsSync(file) && existsSync(head), made.out);
  const pem = readFileSync(file, 'utf8');
  check('the key file is locked with the password', pem.includes('ENCRYPTED PRIVATE KEY'));
  check('nothing printed or written for the gate has the private half or the password', !made.out.includes(password) && !made.out.includes('PRIVATE KEY-----') && !readFileSync(head, 'utf8').includes('PRIVATE'));
  const again = tool(['new']);
  check('it is never replaced', !again.ok && readFileSync(file, 'utf8') === pem);
  rmSync(file);
  check('nor made again when only the private half is missing', !tool(['new']).ok && !existsSync(file));
  const copy = path.join(dir, 'stick.pem');
  writeFileSync(copy, pem);
  check('a good copy passes its check', tool(['check', copy]).ok);
  check('a wrong password does not', !tool(['check', copy], { EQ_KEY_PASS: 'some other words entirely' }).ok);
  writeFileSync(copy, pem.slice(0, 150) + (pem[150] === 'A' ? 'B' : 'A') + pem.slice(151));
  check('a damaged copy does not', !tool(['check', copy]).ok);
  const stranger = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey;
  writeFileSync(copy, stranger.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: password }));
  const wrong = tool(['check', copy]);
  check('nor a good copy of some other key', !wrong.ok && wrong.out.includes('another key'), wrong.out);

  const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey;
  const pub = rawPublic(key);
  check('the key file for the sketch reads back as 65 bytes', headerKeys(head).length === 1 && headerKeys(head)[0].length === 65 && headerKeys(head)[0][0] === 4);
  // A pretend program: 0xE9, the mark, the key, and its own checksum last.
  const program = ({ mark = true, keyIn = pub, size = 5000 } = {}) => {
    const b = Buffer.alloc(size, 0x55); b[0] = 0xe9;
    if (mark) { b.fill(0, 1000, 1084); b.write('EQ-UPDATE-MARK-v1', 1000); b[1020] = 2; b[1021] = 7; b.write('gate-g2-b16-update (b15 + 8 sets)', 1022); }
    keyIn?.copy(b, 2000);
    createHash('sha256').update(b.subarray(0, -32)).digest().copy(b, size - 32);
    return b;
  };
  const r = pack(program(), key, [pub]);
  check('name, board and version come from the program', r.name === 'gate-g2-b16-update' && r.board === 2 && r.fw === 7);
  const d = r.file.subarray(8, 84), sig = r.file.subarray(84, 148);
  check('layout: size, checksum, program', d.readUInt32LE(8) === 5000 && d.subarray(12, 44).equals(createHash('sha256').update(program()).digest()) && r.file.length === 148 + 5000);
  check('and the signature checks', verify('sha256', d, { key: createPublicKey(key), dsaEncoding: 'ieee-p1363' }, sig));
  check('a program with no update code is not signed', throws(() => describe(program({ mark: false }), [pub]), 'never be updated again'));
  check('nor one that does not know the key', throws(() => describe(program({ keyIn: null }), [pub]), 'does not know our key'));
  check('nor with a key the gates do not have', throws(() => pack(program(), stranger, [pub]), 'do not have this key'));
  check('nor one too big for half the memory', throws(() => describe(program({ size: HALF + 4 }), [pub]), 'Too big'));
  const cut = program().subarray(0, 4000);
  check('nor a damaged one', throws(() => describe(cut, [pub]), 'damaged'));
  const ino = readFileSync('firmware/gate-g2/gate-g2.ino', 'utf8');
  const real = headerKeys('firmware/gate-g2/update_key.h');
  check('the project has one key, or stops the compile until it does', real.length === 1 || (real.length === 0 && readFileSync('firmware/gate-g2/update_key.h', 'utf8').includes('#error')));
  check('the first word of FW_BUILD fits in the description', /FW_BUILD "(\S{1,31}) /.test(ino));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(fails ? `\n${fails} FAILED` : '\nall signing checks passed');
process.exit(fails ? 1 : 0);
