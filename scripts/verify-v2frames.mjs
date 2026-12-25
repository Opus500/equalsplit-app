// The four app/firmware combinations, proved against real parsers.
//
//   node scripts/verify-v2frames.mjs
//
// g2 firmware (the v3 board) appends three bytes to STATUS_REPLY and adds a new
// link frame, GATE_INFO 0x22. The compatibility argument rests on two parser
// facts, and both are checked here against the ACTUAL code rather than prose:
//
//   1. The OLD app (the parser at the last commit before g2) reads STATUS_REPLY
//      by MINIMUM length and returns null for an unknown type — so an 11-byte
//      status parses exactly as an 8-byte one, and 0x22 is ignored.
//   2. The NEW app reads the tail only when it is there — an 8-byte status from
//      older firmware, or one cut to 8 bytes by an a3 bridge, means "no caps".
//
// The old parser is taken from git (OLD_REF), written to a temp dir with its
// siblings, and imported — so this cannot drift into testing a description.

import { execFileSync, spawnSync } from 'node:child_process';

// The frame constants are TypeScript ENUMS, which Node's default type stripping
// cannot load. Re-run once with transform-types rather than change app code to
// suit the test runner (the rule _ts-resolve.mjs states).
if (!process.execArgv.includes('--experimental-transform-types')) {
  const r = spawnSync(process.execPath, ['--experimental-transform-types', '--no-warnings', ...process.argv.slice(1)], { stdio: 'inherit' });
  process.exit(r.status ?? 1);
}
await import('./_ts-resolve.mjs');
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';

const OLD_REF = 'fc9fb9a'; // feature/video-stage3 head when g2 began: the parser the store build ships

let failures = 0;
const check = (label, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failures++;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : `\n         got  ${JSON.stringify(got)}\n         want ${JSON.stringify(want)}`}`);
};

const NEW = await import('../src/ble/v2.ts');
const C = await import('../src/ble/v2constants.ts');

const dir = join(tmpdir(), `eq-oldparser-${process.pid}`);
mkdirSync(dir, { recursive: true });
for (const f of ['v2.ts', 'v2constants.ts', 'clockSync.ts', 'base64.ts', 'constants.ts']) {
  const src = execFileSync('git', ['show', `${OLD_REF}:src/ble/${f}`], { encoding: 'utf8' });
  writeFileSync(join(dir, f), src);
}
const OLD = await import(pathToFileURL(join(dir, 'v2.ts')).href);

// A g2 STATUS_REPLY from a rev-3 gate: id 2, threshold 100, battery 82%, queue 0,
// fw 4, caps = display|buttons|buzzer|synced|set1, then hw 3, caps2, flags.
const caps2v3 = C.CAP2_BATTERY | C.CAP2_BUZZER | C.CAP2_START_SIGNAL | C.CAP2_ARM | C.CAP2_LUNA_LOWPOWER;
const status11 = new Uint8Array([0x41, 2, 100, 0, 82, 0, 4, 0x01 | 0x02 | 0x04 | 0x08 | (1 << 4), 3, caps2v3, C.GI_PHONE]);
const status8 = status11.slice(0, 8);
// a3 firmware: battery 0xFF, no buzzer bit, fw 3
const statusA3 = new Uint8Array([0x41, 2, 100, 0, 0xff, 0, 3, 0x01 | 0x02 | 0x08 | (1 << 4)]);
const gateInfo = new Uint8Array([0x22, 1, 2, 3, caps2v3, 82, 0x10, 0x0f, C.GI_LOW_BATT | C.GI_PHONE, 4]);

console.log('\n1. OLD app + g2 firmware: nothing it reads changes, nothing new reaches it');
{
  const a = OLD.parseV2Frame(status11);
  const b = OLD.parseV2Frame(status8);
  check('an 11-byte status parses', a?.kind, 'status');
  check('identically to its first 8 bytes', a, b);
  check('the old app sees the fields it always saw', [a.gateId, a.thresholdCm, a.fwVer, a.caps.timeSynced, a.caps.setNumber], [2, 100, 4, true, 1]);
  check('GATE_INFO is an unknown type to it', OLD.parseV2Frame(gateInfo), null);
  for (const t of [C.V2Cmd.Arm, C.V2Cmd.Beep, C.V2Cmd.StartSignal]) {
    check(`and so is a frame typed 0x${t.toString(16)}`, OLD.parseV2Frame(new Uint8Array([t, 1, 1, 1, 1, 1, 1])), null);
  }
  // A start-signal BUZZER_FIRED carries flags bit0. The old app parses it as a
  // plain buzzer frame — it has no engine that consumes those — and never sends
  // START_SIGNAL, so it can never receive one.
  check('a start-signal BUZZER_FIRED is still a well-formed buzzer frame to it',
    OLD.parseV2Frame(new Uint8Array([0x03, 1, 1, 2, 3, 4, 0x01]))?.kind, 'buzzer');
}

console.log('\n2. NEW app + older firmware: an 8-byte status means no capabilities');
{
  const a = NEW.parseV2Frame(statusA3);
  check('a3 status parses', a?.kind, 'status');
  check('with no g2 tail', a.ext, null);
  check('and battery not sensed', a.batteryPct, C.BATTERY_NOT_SENSED);
  check('and no buzzer', a.caps.buzzerWired, false);
}

console.log('\n3. NEW app + g2 firmware through an a3 BRIDGE: the tail is cut, read as none');
{
  const a = NEW.parseV2Frame(status8);
  check('the first 8 bytes still parse', a?.kind, 'status');
  check('with no tail', a.ext, null);
}

console.log('\n4. NEW app + g2 firmware: the tail and GATE_INFO are read');
{
  const a = NEW.parseV2Frame(status11);
  check('the tail', a.ext, { hwRev: 3, caps2: caps2v3, flags: C.GI_PHONE });
  check('battery in the reserved byte', a.batteryPct, 82);
  const g = NEW.parseV2Frame(gateInfo);
  check('GATE_INFO parses', g?.kind, 'gateInfo');
  check('its fields', g.hw, {
    hwRev: 3, caps2: caps2v3, batteryPct: 82, batteryMv: 0x0f10, lowBattery: true,
    flags: C.GI_LOW_BATT | C.GI_PHONE, fwVer: 4, blocked: false, timing: false,
  });
  check('a rev-2 GATE_INFO says battery not sensed',
    NEW.parseV2Frame(new Uint8Array([0x22, 1, 1, 2, C.CAP2_ARM, 0xff, 0, 0, 0, 4])).hw.batteryPct, null);
  check('a short GATE_INFO is refused', NEW.parseV2Frame(gateInfo.slice(0, 9)), null);
  check('so is version 0', NEW.parseV2Frame(new Uint8Array([0x22, 0, ...gateInfo.slice(2)])), null);
  check('a longer, later version still parses its v1 fields',
    NEW.parseV2Frame(new Uint8Array([...gateInfo.slice(0, 1), 2, ...gateInfo.slice(2), 9, 9])).hw.hwRev, 3);
}

console.log('\n5. builders match the firmware layout');
{
  check('ARM on', Array.from(NEW.buildArm(true)), [0x38, 1]);
  check('ARM off', Array.from(NEW.buildArm(false)), [0x38, 0]);
  check('BEEP', Array.from(NEW.buildBeep(1, C.BeepPattern.Finish)), [0x39, 1, 2]);
  check('START_SIGNAL 1500..3000', Array.from(NEW.buildStartSignal(1, 1500, 3000)), [0x3a, 1, 0xdc, 0x05, 0xb8, 0x0b]);
  check('START_SIGNAL cancel', Array.from(NEW.buildStartSignal(1, 0, 0)), [0x3a, 1, 0, 0, 0, 0]);
}

console.log('\n6. the start-signal run: the clock starts when the sound REACHES the athlete');
{
  const e = new NEW.StartSignalEngine(1, 2);
  e.setSynced(1, true); e.setSynced(2, true);
  const buzz = (us, flags) => ({ kind: 'buzzer', gateId: 1, micros: us, flags });
  const brk = (g, us) => ({ kind: 'beam', edge: 'break', gateId: g, micros: us, flags: 0 });
  e.arm(2 * C.SOUND_MS_PER_M);                          // 2 m: 5.83 ms
  check('a plain BUZZER_FIRE does not start it', (e.ingest(buzz(1_000_000, 0)), e.state), 'waiting');
  check('a start-gate break before the go is ignored', (e.ingest(brk(1, 1_100_000)), e.state), 'waiting');
  e.ingest(buzz(2_000_000, C.BUZZER_FLAG_START_SIGNAL));
  check('the go starts it', e.state, 'running');
  e.ingest(brk(1, 2_400_000));
  const r = e.ingest(brk(2, 6_000_000));
  check('the run completes on the finish gate', !!r, true);
  check('total = finish - (go + 5.83 ms)', r.totalMs, Math.round((6_000_000 - 2_000_000 - 5830) / 1000));
  check('split 1 = gate 1 - (go + comp)', r.split1Ms, Math.round((2_400_000 - 2_000_000 - 5830) / 1000));
  check('split 2 = finish - gate 1', r.split2Ms, 3600);
  check('splits add up to the total, within rounding', Math.abs(r.split1Ms + r.split2Ms - r.totalMs) <= 1, true);
  check('it returns to idle', e.state, 'idle');

  const w = new NEW.StartSignalEngine(1, 2);
  w.arm(0);
  w.ingest(buzz(0xffff_ff00, C.BUZZER_FLAG_START_SIGNAL));
  const wr = w.ingest(brk(2, 0x0000_1000));
  check('across the 71.6-min micros wrap', wr.totalMs, Math.round((0x1000 + 0x100) / 1000));
  check('an unsynced finish gate is reported, not hidden', wr.synced, false);
}

console.log('\n7. live distance preview and the blocked flag (gate-g2-b1)');
{
  const dist = new Uint8Array([0x23, 1, 0x58, 0x02, 0x10, 0x27, 0x03]); // 600 cm, amp 10000, trigger+blocked
  check('the old app ignores DIST', OLD.parseV2Frame(dist), null);
  const d = NEW.parseV2Frame(dist);
  check('the new app reads it', { k: d.kind, g: d.gateId, c: d.distCm, a: d.amp, w: d.wouldTrigger, b: d.blocked },
    { k: 'dist', g: 1, c: 600, a: 10000, w: true, b: true });
  check('a short DIST is refused', NEW.parseV2Frame(dist.slice(0, 6)), null);
  check('a 10-byte GATE_INFO (g2 builds before b1) is not blocked', NEW.parseV2Frame(gateInfo).hw.blocked, false);
  check('an 11-byte one carries the flag',
    NEW.parseV2Frame(new Uint8Array([...gateInfo, C.GI2_BLOCKED])).hw.blocked, true);
  check('byte 10 bit 1 is "this gate knows a rep is armed" (gate-g2-b5)',
    [0, C.GI2_BLOCKED, C.GI2_TIMING].map((x) => NEW.parseV2Frame(new Uint8Array([...gateInfo, x])).hw.timing), [false, false, true]);
  check('and the old app still ignores GATE_INFO of any length', OLD.parseV2Frame(new Uint8Array([...gateInfo, 1])), null);
  check('PREVIEW on', Array.from(NEW.buildPreview(0xff, true)), [0x3b, 0xff, 1]);
}

console.log('\n=============================');
console.log(failures === 0 ? 'RESULT: OK — every app/firmware pairing parses as designed.' : `RESULT: ${failures} FAILURE(S)`);
process.exitCode = failures === 0 ? 0 : 1;
