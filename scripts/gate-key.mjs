// The signing key for gate updates. A gate takes an update only if this key signed it.
//   node scripts/gate-key.mjs new              make the key (once, ever)
//   node scripts/gate-key.mjs check [file]     prove that a copy works: run it on each backup
//   node scripts/gate-key.mjs show             the key number the gates and the key card should show
// The private half is written outside this project, locked with a password only you know.
// docs/SIGNING-KEY.md is the walkthrough.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Tests set EQ_KEY_FILE, EQ_KEY_HEADER and EQ_KEY_PASS, for throwaway keys.
export const KEY_FILE = process.env.EQ_KEY_FILE ?? path.join(homedir(), 'EqualSplit-signing-key', 'equalsplit-gate-key.pem');
export const KEY_HEADER = process.env.EQ_KEY_HEADER ?? path.join(root, 'firmware/gate-g2/update_key.h');

/** A public key as the gate has it: 04, x, y. */
export function rawPublic(key) {
  const { x, y } = createPublicKey(key).export({ format: 'jwk' });
  return Buffer.concat([Buffer.from([4]), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')]);
}
export const keyNumber = (raw) => createHash('sha256').update(raw).digest('hex').slice(0, 8).toUpperCase();
/** The keys this version of the firmware accepts; [] before the key is made. */
export function headerKeys(file = KEY_HEADER) {
  const s = existsSync(file) ? readFileSync(file, 'utf8') : '';
  return [...s.matchAll(/\{((?:\s*0x[0-9a-f]{2},?){65})\s*\}/gi)].map((m) => Buffer.from(m[1].match(/0x[0-9a-f]{2}/gi).map(Number)));
}
function header(raw) {
  const rows = [];
  for (let i = 0; i < 65; i += 13) rows.push('   ' + [...raw.subarray(i, i + 13)].map((b) => ` 0x${b.toString(16).padStart(2, '0')}`).join(','));
  return `// The public half of the key that signs gate updates (docs/SIGNING-KEY.md). Safe to share and to
// commit. Made by scripts/gate-key.mjs. Key number ${keyNumber(raw)}.
// DO NOT CHANGE IT once gates have shipped: they take an update only from a key they already have.
static const uint8_t UPD_KEYS[][65] = { {
${rows.join(',\n')}
} };
`;
}
/** Asks without showing what is typed. */
export function askPassword(question) {
  if (process.env.EQ_KEY_PASS) return Promise.resolve(process.env.EQ_KEY_PASS);
  const { stdin, stdout } = process;
  if (!stdin.isTTY) throw new Error('Run this in a terminal window, so it can ask for the password.');
  return new Promise((resolve) => {
    let s = '';
    stdout.write(question);
    stdin.setRawMode(true); stdin.resume(); stdin.setEncoding('utf8');
    const on = (chunk) => {
      for (const c of chunk) {
        if (c === '\u0003') { stdout.write('\n'); process.exit(1); }
        if (c === '\r' || c === '\n') { stdin.off('data', on); stdin.setRawMode(false); stdin.pause(); stdout.write('\n'); resolve(s); return; }
        if (c === '\u007f' || c === '\b') { if (s) { s = s.slice(0, -1); stdout.write('\b \b'); } } else if (c >= ' ') { s += c; stdout.write('*'); }
      }
    };
    stdin.on('data', on);
  });
}
export async function openKey(file = KEY_FILE) {
  if (!existsSync(file)) throw new Error(`There is no key at ${file}`);
  const pem = readFileSync(file, 'utf8');
  const passphrase = await askPassword('Key password: ');
  try { return createPrivateKey({ key: pem, passphrase }); } catch { throw new Error('That password does not open this file. Or the file is damaged.'); }
}

async function make() {
  if (existsSync(KEY_FILE)) throw new Error(`A key is already there, and is never replaced: ${KEY_FILE}`);
  if (headerKeys().length) throw new Error('This project already has a key. Gates that have it take updates from no other.\nIf the private half is missing from this computer, copy it back from a backup.');
  console.log('Choose a password for the key. Four or more unrelated words are good; at least 16 characters.\nNobody can recover it. Nothing you type is shown, only stars.\n');
  const a = await askPassword('New password:    ');
  if (a.length < 16) throw new Error('Too short: 16 characters or more. Nothing was made.');
  if (a !== a.trim()) throw new Error('It starts or ends with a space, which is easy to lose. Nothing was made.');
  if ((await askPassword('The same again:  ')) !== a) throw new Error('They are not the same. Nothing was made.');
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: a });
  mkdirSync(path.dirname(KEY_FILE), { recursive: true });
  writeFileSync(KEY_FILE, pem, { flag: 'wx', mode: 0o600 });
  const back = createPrivateKey({ key: readFileSync(KEY_FILE, 'utf8'), passphrase: a });   // read back before anything relies on it
  const raw = rawPublic(back);
  writeFileSync(KEY_HEADER, header(raw));
  console.log(`\nDone.\n  Key number:   ${keyNumber(raw)}   (write this on your key card)\n  Private key:  ${KEY_FILE}\n  Public half:  ${KEY_HEADER}\n\nNow make two backups BEFORE any gate is flashed: docs/SIGNING-KEY.md, step 2.`);
}
async function check(file) {
  const keys = headerKeys();
  if (!keys.length) throw new Error('This project has no key yet. Run: node scripts/gate-key.mjs new');
  console.log(`Checking ${file}`);
  const key = await openKey(file);
  const msg = Buffer.from(`equalsplit ${Date.now()}`);
  const raw = rawPublic(key);
  const mine = keys.some((k) => k.equals(raw));
  if (!mine) throw new Error(`The password is right, but this is another key (${keyNumber(raw)}). The gates have ${keys.map(keyNumber).join(', ')}.`);
  if (!verify('sha256', msg, createPublicKey(key), sign('sha256', msg, key))) throw new Error('It opened, but a test signature failed.');
  console.log(`\nThis copy works. Key number ${keyNumber(raw)}.`);
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, file] = process.argv.slice(2);
  try {
    if (cmd === 'new') await make();
    else if (cmd === 'check') await check(file ? path.resolve(file) : KEY_FILE);
    else if (cmd === 'show') console.log(headerKeys().map(keyNumber).join('\n') || 'No key yet. Run: node scripts/gate-key.mjs new');
    else console.log('node scripts/gate-key.mjs new | check [file] | show');
  } catch (e) { console.error(`\n${e.message}`); process.exitCode = 1; }
}
