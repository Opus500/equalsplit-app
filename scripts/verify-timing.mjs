// Timing maths, BLE message parsing and capability detection, against the app's own code.
//
//   node scripts/verify-timing.mjs
//
// The gate sends raw microseconds that roll over every ~71.6 minutes; the app does all
// the subtraction. Sections 1-5 prove that subtraction in every engine, including
// across a rollover. Sections 6-7 prove the parser never throws, never reads past a
// short frame, and never invents a capability.
import { spawnSync } from 'node:child_process';

// The frame constants are TypeScript enums; see verify-v2frames.mjs.
if (!process.execArgv.includes('--experimental-transform-types')) {
  const r = spawnSync(process.execPath, ['--experimental-transform-types', '--no-warnings', ...process.argv.slice(1)], { stdio: 'inherit' });
  process.exit(r.status ?? 1);
}
await import('./_ts-resolve.mjs');
const V = await import('../src/ble/v2.ts');
const { sdiff32, gateUsToPhoneMs, buildAnchor } = await import('../src/ble/clockSync.ts');
const { passedLockoutUs, passedLockoutMs } = await import('../src/ble/lockout.ts');
const { DrillEngine, DRILL_L_DRILL, DRILL_SHUTTLE } = await import('../src/ble/drills.ts');
const { RepeatEngine, RestRepEngine, REPEAT_CONTINUOUS, REPEAT_REST } = await import('../src/ble/repeats.ts');

let failures = 0;
const check = (label, got, want = true) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failures++;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : `\n         got  ${JSON.stringify(got)}\n         want ${JSON.stringify(want)}`}`);
};
// repeatable pseudo-random numbers, so a failure can be run again
let seed = 12345;
const rnd = (n) => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0), Math.floor((seed / 2 ** 32) * n));

const WRAP = 2 ** 32;
const beam = (gateId, us, edge = 'break') => ({ kind: 'beam', edge, gateId, micros: ((us % WRAP) + WRAP) % WRAP, flags: 0 });
/** instants to start from: ordinary, just before the rollover, at zero */
const STARTS = [5_000_000, WRAP - 1_000_000, WRAP - 1, 0, 2 ** 31 - 10];

console.log('\n1. microsecond subtraction across the rollover');
check('plain', sdiff32(3_500_000, 1_000_000), 2_500_000);
check('across the rollover', sdiff32(500_000, WRAP - 500_000), 1_000_000);
check('backwards is negative, not huge', sdiff32(1_000_000, 3_000_000), -2_000_000);
{
  let bad = 0;
  for (let i = 0; i < 20000; i++) {
    const a = rnd(WRAP), d = rnd(2 ** 31 - 1) - 2 ** 30;
    if (sdiff32((((a + d) % WRAP) + WRAP) % WRAP, a) !== d) bad++;
  }
  check('20,000 random pairs, any start, up to ±18 min apart', bad, 0);
}

console.log('\n2. Timer (gate 1 to gate 2)');
for (const s of STARTS) {
  const e = new V.V2RunEngine();
  e.setSynced(1, true); e.setSynced(2, true);
  e.arm();
  e.onBeamBreak(2, s, 0);                       // finish gate before the start: ignored
  e.onBeamBreak(1, s % WRAP, 0);
  e.onBeamBreak(1, (s + 40_000) % WRAP, 0);     // the trailing arm at gate 1: ignored
  const r = e.onBeamBreak(2, (s + 4_567_499) % WRAP, 0);
  check(`from ${s}: 4.567499 s is 4567 ms`, [r?.splitMs, r?.synced, e.state], [4567, true, 'idle']);
}
{
  const e = new V.V2RunEngine();
  e.setSynced(1, true);
  e.arm(); e.onBeamBreak(1, 0, 0);
  check('finish gate never confirmed synced: withheld', e.onBeamBreak(2, 2_000_000, 0).synced, false);
  check('not armed: a crossing does nothing', e.onBeamBreak(1, 0, 0), null);
}

console.log('\n3. L Drill and Shuttle');
for (const s of STARTS) {
  const d = new DrillEngine({ ...DRILL_L_DRILL });
  d.setSynced(1, true); d.setSynced(2, true);
  d.arm();
  d.ingest(beam(1, s - 900_000), 0);
  d.ingest(beam(1, s, 'clear'), 0);                       // hand lifts: t0
  d.ingest(beam(2, s + 2_000_000), 0);                    // early pass, inside the grace
  const r = d.ingest(beam(2, s + 7_250_400), 0);
  check(`L Drill from ${s}: early pass ignored, 7.2504 s is 7250 ms`, [r?.splitMs, r?.synced], [7250, true]);

  const h = new DrillEngine({ ...DRILL_SHUTTLE });
  h.ingest(beam(1, s - 900_000), 0);                      // already standing in the beam
  h.arm();
  check('  Shuttle: standing in the beam at arm is "set"', h.state, 'set');
  h.ingest(beam(1, s, 'clear'), 0);
  h.ingest(beam(1, s + 300_000), 0);                      // a limb, inside the lockout
  h.ingest(beam(1, s + 1_900_000), 0);                    // pass 1
  h.ingest(beam(1, s + 1_950_000), 0);                    // same body
  const q = h.ingest(beam(1, s + 4_600_000), 0);          // pass 2
  check('  Shuttle: two passes, limbs ignored, no sync needed', [q?.splitMs, q?.counted, q?.synced], [4600, 2, true]);
}

console.log('\n4. repeats');
for (const s of STARTS) {
  const e = new RepeatEngine({ ...REPEAT_CONTINUOUS, lockoutMs: 2000 });
  e.arm(0);
  [0, 500_000, 62_000_000, 126_500_000].forEach((o) => e.ingest(beam(1, s + o), 0));
  e.ingest(beam(2, s + 90_000_000), 0);
  const set = e.end(0);
  check(`laps from ${s}: double break and other gate ignored`, [set.intervals.map((i) => i.ms), set.totalMs], [[62000, 64500], 126500]);
}
{
  const e = new RestRepEngine({ ...REPEAT_REST, lockoutMs: 2000 });
  e.arm(1000);
  e.ingest(beam(1, 0), 1500);
  check('rest rep: tap to crossing, on the phone clock', e.ingest(beam(1, 0), 31_250)?.ms, 30_250);
}
check('lockout edge, gate clock: exactly at the limit counts', [passedLockoutUs(1_999_999, 0, 2000), passedLockoutUs(2_000_000, 0, 2000)], [false, true]);
check('lockout, phone clock', [passedLockoutMs(1999, 0, 2000), passedLockoutMs(2000, 0, 2000)], [false, true]);

console.log('\n4b. start signal (go tone to finish, sound travel taken off)');
for (const s of STARTS) {
  const e = new V.StartSignalEngine(1, 2);
  e.setSynced(1, true); e.setSynced(2, true);
  e.arm(5.8);
  const go = (us, flags) => ({ kind: 'buzzer', gateId: 1, micros: us % WRAP, flags });
  e.ingest(go(s, 0));                                     // an ordinary beep is not "go"
  check(`from ${s}: a plain beep does not start the clock`, e.state, 'waiting');
  e.ingest(go(s, 1));
  e.ingest(beam(1, s + 400_000));
  e.ingest(beam(1, s + 450_000));                         // trailing arm: first break kept
  const r = e.ingest(beam(2, s + 5_005_800));
  check('  total, reaction and run', [r?.totalMs, r?.split1Ms, r?.split2Ms, r?.synced], [5000, 394, 4606, true]);
}
{
  const e = new V.StartSignalEngine(1, 2);
  e.setSynced(1, true); e.arm(0);
  e.ingest({ kind: 'buzzer', gateId: 1, micros: 0, flags: 1 });
  check('finish gate never confirmed synced: withheld', e.ingest(beam(2, 2_000_000)).synced, false);
}

{
  // The start with three beeps, and someone who leaves early. Seconds from "set"; go is at 2.
  // Each step is [what, second, gate]. Steps reach the phone in the order written.
  const play = (base, ...steps) => {
    const e = new V.StartSignalEngine(1, 2);
    e.setSynced(1, true); e.setSynced(2, true);
    e.arm(0, 1500);
    let out = null;
    for (const [what, s, gate = 1] of steps) {
      const micros = (base + Math.round(s * 1e6) + WRAP) % WRAP;
      const flags = { marks: 2, set: 4, go: 1 }[what];
      const r = e.ingest(flags ? { kind: 'buzzer', gateId: gate, micros, flags } : beam(gate, micros));
      if (r) out = r;
    }
    return out && { total: out.totalMs, s1: out.split1Ms, s2: out.split2Ms, fs: out.falseStart, early: out.earlyMs, state: e.state };
  };
  const B = [['marks', -5], ['set', 0]];
  const clean = { total: 5000, s1: 600, s2: 4400, fs: false, early: null, state: 'idle' };
  for (const s of STARTS) {
    check(`from ${s}: a clean start`, play(s, ...B, ['go', 2], ['x', 2.6], ['x', 7, 2]), clean);
    check('  crossings before "set" mean nothing', play(s, ['x', -6], ['marks', -5], ['x', -3], ['x', -2, 2], ['set', 0], ['go', 2], ['x', 2.6], ['x', 7, 2]), clean);
    check('  between "set" and go: labelled, and timed from the crossing after go', play(s, ...B, ['x', 1], ['go', 2], ['x', 2.6], ['x', 7, 2]), { ...clean, fs: true });
    check('  the finish gate counts too', play(s, ...B, ['x', 1, 2], ['go', 2], ['x', 2.6], ['x', 7, 2]), { ...clean, fs: true });
    check('  never back at gate 1: gate 1 to gate 2, from the LAST early crossing', play(s, ...B, ['x', 0.5], ['x', 1.58], ['go', 2], ['x', 5.27, 2]), { total: 3690, s1: null, s2: 3690, fs: true, early: 420, state: 'idle' });
    check('  an early crossing the phone hears about after go is still early', play(s, ...B, ['go', 2], ['x', 1.9], ['x', 2.6], ['x', 7, 2]), { ...clean, fs: true });
    check('  one just after go, heard about before it, is not', play(s, ...B, ['x', 2.01], ['go', 2], ['x', 7, 2]), { total: 5000, s1: 10, s2: 4990, fs: false, early: null, state: 'idle' });
    check('  the report of "set" lost: the shortest wait is used', play(s, ['marks', -5], ['x', 0.4], ['x', 0.6], ['go', 2], ['x', 2.6], ['x', 7, 2]), { ...clean, fs: true });
    check('  and a crossing that may have been before it does not count', play(s, ['marks', -5], ['x', 0.4], ['go', 2], ['x', 2.6], ['x', 7, 2]), clean);
  }
  check('only gate 2 was crossed after go: no splits', play(0, ...B, ['go', 2], ['x', 7, 2]), { total: 5000, s1: null, s2: null, fs: false, early: null, state: 'idle' });
  check('nobody has finished: no run', play(0, ...B, ['x', 1, 2], ['go', 2], ['x', 2.6]), null);
  check('a beep from the other gate is not go', play(0, ...B, ['go', 2, 2], ['x', 2.6], ['x', 7, 2]), null);
  const old = new V.StartSignalEngine(1, 2);
  old.setSynced(1, true); old.setSynced(2, true); old.arm(0, 1500);
  old.ingest(beam(1, 1e6)); old.setAsked(); old.ingest(beam(1, 9e6)); old.ingest({ kind: 'buzzer', gateId: 1, micros: 20e6, flags: 1 });
  const o = old.ingest(beam(2, 25e6));
  check('older gate: from the moment it is asked for "set", however long ago that was', [o.falseStart, o.earlyMs, o.totalMs], [true, 11000, 16000]);
}
{
  // Quick start: GO alone. Seconds from go. Gate 1 in the last 2 s before it is a false start.
  const quick = (base, ...steps) => {
    const e = new V.StartSignalEngine(1, 2);
    e.setSynced(1, true); e.setSynced(2, true); e.arm(0, 500, true);
    let r = null;
    for (const [s, gate] of steps) {
      const micros = (base + Math.round(s * 1e6) + WRAP) % WRAP;
      r = e.ingest(gate ? beam(gate, micros) : { kind: 'buzzer', gateId: 1, micros, flags: 0x11 }) ?? r;
    }
    return r && [r.falseStart, r.totalMs, r.split1Ms, r.split2Ms, r.earlyMs, r.quick];
  };
  for (const s of STARTS) {
    check(`from ${s}: a quick start`, quick(s, [0], [0.6, 1], [5, 2]), [false, 5000, 600, 4400, null, true]);
    check('  walking to the line, more than 2 s before GO', quick(s, [-2.1, 1], [0], [0.6, 1], [5, 2]), [false, 5000, 600, 4400, null, true]);
    check('  gate 1 in the last 2 s, then again: likely false start, timed from GO', quick(s, [-1.9, 1], [0], [0.6, 1], [5, 2]), [true, 5000, 600, 4400, null, true]);
    check('  gate 1 only before GO: gate 1 to gate 2, and how early', quick(s, [-0.5, 1], [0], [3.5, 2]), [true, 4000, null, 4000, 500, true]);
    check('  the same, heard about after GO', quick(s, [0], [-0.5, 1], [3.5, 2]), [true, 4000, null, 4000, 500, true]);
    check('  someone at the finish gate before GO is not a false start', quick(s, [-1, 2], [0], [0.6, 1], [5, 2]), [false, 5000, 600, 4400, null, true]);
  }
}
{
  // The bytes, against what gate-g2-b14 reads (firmware/host-test, mode2-start).
  const f = V.buildFullStart(1, { marksMs: 3000, setMs: 2000, goMinMs: 1500, goMaxMs: 1501 }, 7);
  check('START_SIGNAL, whole', [...f], [0x3a, 1, 0xdc, 5, 0xdd, 5, 0xb8, 0x0b, 0xd0, 7, 7]);
  check('carried inside a SET_PARAM', [...V.buildCarried(f)], [0x36, 1, 0, 0xff, 0, ...f]);
  check('the cancel, to every gate', [...V.buildCarried(V.buildStartSignal(0xff, 0, 0))], [0x36, 0xff, 0, 0xff, 0, 0x3a, 0xff, 0, 0, 0, 0]);
  check('GATE_RUN', [0, 1, 2].map((x) => V.parseV2Frame(new Uint8Array([5, 2, 1, 0, 0, 0, x]))).map((x) => [x.kind, x.gateId, x.micros, x.says]), [['gateRun', 2, 1, 'stopped'], ['gateRun', 2, 1, 'armed'], ['gateRun', 2, 1, 'go']]);
}
{
  const P = await import('../src/ble/startPlan.ts');
  const D = P.DEFAULT_DELAYS;
  // START_BEEPS, against what gate-g2-b15 reads (firmware/host-test, mode2-beeps).
  const list = (style, d) => V.buildStartBeeps(1, P.startSteps(style, d).map((s) => ({ sound: s.event, minMs: s.wait.min, maxMs: s.wait.max })), 9);
  check('quick start, random 2 to 4 s', [...list('quick', D)], [0x3c, 1, 9, 1, 7 | 0x40 | 0x80, 0xd0, 7, 0xa0, 0x0f]);
  check('quick start, fixed', [...list('quick', { ...D, quick: { min: 3000, max: 3000 } })], [0x3c, 1, 9, 1, 7 | 0x80, 0xb8, 0x0b]);
  check('Mode 2 as a list: marks, set, GO', [...list('mode2', D)], [0x3c, 1, 9, 3, 8, 0, 0, 6, 0x88, 0x13, 7 | 0x40 | 0x80, 0xdc, 5, 0xb8, 0x0b]);
  const r = { min: 1000, max: 2000 };
  const whole = V.buildCarriedWhole(list('mode2', { marks: r, set: r, go: r, quick: r }));
  check('carried in param 0x00FE, and all random still fits an a3 gate', [[...whole.slice(0, 6)], whole.length], [[0x36, 1, 0, 0xfe, 0, 0x3c], 24]);
  const { goTag } = await import('../src/runs/flags.ts');
  check('how a run was started, in words', [{ startSource: 'buzzer', startStyle: 'quick' }, { startSource: 'buzzer', startStyle: 'full' }, { startSource: 'buzzer' }, { startSource: 'button' }, { startSource: 'gate' }].map((x) => goTag(JSON.stringify(x))), ['Quick start', 'Mode 2', 'Mode 2', 'button 2', null]);
  check('the waits Louis asked for', D, { marks: { min: 0, max: 0 }, set: { min: 5000, max: 5000 }, go: { min: 1500, max: 3000 }, quick: { min: 2000, max: 4000 } });
  check('nothing saved, rubbish, or out of range: the defaults', [null, '{', '{"marks":{"min":-1,"max":5},"go":{"min":5000,"max":2000},"set":{"min":1,"max":1}}'].map((j) => P.parseDelays(j)), [D, D, D]);
  check('the first wait has its own key', ['7000', '0', null, 'x', '-1', '99000'].map((m) => P.parseDelays(null, m).marks.min), [7000, 0, 0, 0, 0, 0]);
  check('an old 10 s first wait, saved with the others, is not kept', P.parseDelays('{"marks":{"min":10000,"max":10000},"set":{"min":2000,"max":2000},"go":{"min":2000,"max":2000}}'), { marks: { min: 0, max: 0 }, set: { min: 2000, max: 2000 }, go: { min: 2000, max: 2000 }, quick: D.quick });
  const mine = { marks: { min: 0, max: 0 }, set: { min: 2000, max: 8000 }, go: { min: 2000, max: 2000 }, quick: { min: 5000, max: 5000 } };
  check('saved waits come back', P.parseDelays(JSON.stringify(mine)), mine);
  check('the ends of a range push each other, never cross', [P.moveWait(D.go, 'min', 4000, 'go'), P.moveWait(D.go, 'max', 1000, 'go')], [{ min: 4000, max: 4000 }, { min: 1000, max: 1000 }]);
  check('limits hold: set to go is never 0, which would be a cancel', [P.moveWait(D.go, 'both', 0, 'go').min, P.moveWait(D.marks, 'both', 1e9, 'marks').max, P.moveWait(D.marks, 'both', -1, 'marks').min], [500, 30000, 0]);
  check('every wait fits the gate\'s 16 bits', Object.values(P.WAIT_LIMITS).every((l) => l.max <= 65535), true);
  let bad = 0;
  for (const key of ['marks', 'set', 'go', 'quick']) for (let v = P.WAIT_LIMITS[key].min; v <= P.WAIT_LIMITS[key].max; v += P.WAIT_LIMITS[key].step) {
    const r = P.setRandom({ min: v, max: v }, true, key);
    if (!(r.min < r.max) || r.min < P.WAIT_LIMITS[key].min || r.max > P.WAIT_LIMITS[key].max) bad++;
    const f = P.setRandom(r, false, key); if (f.min !== f.max) bad++;
  }
  check('fixed to random always opens a range, and back closes it', bad, 0);
  check('a pick stays inside', [0, 0.5, 0.999999].map((x) => P.pickWait(D.go, () => x)), [1500, 2250, 3000]);
}

console.log('\n5. gate clock to phone clock (the live figure only)');
{
  const s = (rttMs, gateUs, midPhoneMs) => ({ rttMs, gateUs, midPhoneMs });
  const a = buildAnchor([s(40, 1_020_000, 520), s(12, 2_000_000, 1500), s(90, 3_045_000, 2500)]);
  check('the quickest reply is the one used', [a.anchor.g0Us, a.minRttMs], [2_000_000, 12]);
  check('maps forwards', gateUsToPhoneMs(3_000_000, a.anchor), 2500);
  check('maps across the rollover', gateUsToPhoneMs(500_000, { g0Us: WRAP - 500_000, p0Ms: 100 }), 1100);
  check('no replies: no anchor', buildAnchor([]), null);
}

console.log('\n6. message parsing');
const P = (...b) => V.parseV2Frame(new Uint8Array(b));
check('break', P(1, 2, 0x78, 0x56, 0x34, 0xf2, 0), { kind: 'beam', edge: 'break', gateId: 2, micros: 0xf2345678, flags: 0 });
check('clear', P(2, 1, 1, 0, 0, 0, 0)?.edge, 'clear');
check('buzzer / button', [P(3, 1, 1, 0, 0, 0, 1)?.kind, P(4, 1, 1, 0, 0, 0, 0)?.kind], ['buzzer', 'button']);
check('heartbeat, with and without a set', [P(0x20, 1, 2, 3, 4, 5, 6, 2), P(0x20, 1, 2, 3, 4, 5, 6)].map((f) => [f.mac, f.setNumber, f.maxSet]), [['01:02:03:04:05:06', 2, 3], ['01:02:03:04:05:06', null, 3]]);
check('and the highest set a newer gate says it accepts', [P(0x20, 1, 2, 3, 4, 5, 6, 8, 8)].map((f) => [f.setNumber, f.maxSet]), [[8, 8]]);
check('ping reply', P(0x40, 1, 0, 0, 0, 2, 0, 0, 0x80), { kind: 'pingReply', appMicros: 1, gateMicros: 0x80000002 });
{
  const MIN = { 1: 7, 2: 7, 3: 7, 4: 7, 5: 7, 0x20: 7, 0x40: 9, 0x41: 8, 0x22: 10, 0x23: 7 };
  let threw = 0, shortOk = 0, unknownOk = 0;
  for (let type = 0; type < 256; type++) {
    for (let len = 0; len <= 32; len++) {
      const b = new Uint8Array(len).map(() => rnd(256));
      if (len) b[0] = type;
      let f;
      try { f = V.parseV2Frame(b); } catch { threw++; continue; }
      if (f && len < (MIN[type] ?? 0)) shortOk++;
      if (f && MIN[type] === undefined) unknownOk++;
    }
  }
  check('all 256 types at every length 0-32: never throws', threw, 0);
  check('a frame shorter than its type needs is refused', shortOk, 0);
  check('an unknown type is ignored', unknownOk, 0);
}
{
  const b = V.buildSetParam(2, V.PARAM_THRESHOLD_CM, 250, true);
  check('detection distance command: gate 2, saved, 250 cm', [...b], [0x36, 2, 1, 3, 0, 250, 0, 0, 0]);
  check('ids command', [...V.buildAssignIds([{ mac: new Uint8Array([1, 2, 3, 4, 5, 6]), id: 1 }, { mac: new Uint8Array([7, 8, 9, 10, 11, 12]), id: 2 }])], [0x30, 2, 1, 2, 3, 4, 5, 6, 1, 7, 8, 9, 10, 11, 12, 2]);
}

console.log('\n7. what a gate says it can do');
const status = (caps, ...tail) => P(0x41, 1, 100, 0, 0xff, 0, 3, caps, ...tail);
{
  const NAMES = ['hasDisplay', 'hasButtons', 'buzzerWired', 'timeSynced'];
  NAMES.forEach((n, i) => {
    const c = status(1 << i).caps;
    check(`bit ${i} is ${n}, and only that`, NAMES.filter((k) => c[k]), [n]);
  });
  check('set number 0-3, reboot pending', [0x00, 0x10, 0x20, 0x30, 0xb0].map((c) => { const k = status(c).caps; return [k.setNumber, k.rebootPending]; }), [[0, false], [1, false], [2, false], [3, false], [3, true]]);
  check('distance is 16-bit', P(0x41, 1, 0x20, 0x03, 0xff, 0, 3, 0).thresholdCm, 800);
}
{
  // every caps2 and flag bit on its own, from both messages that carry them
  const info = (caps2, flags, flags2) => P(0x22, 1, 1, 3, caps2, 50, 0x10, 0x0f, flags, 4, flags2);
  let wrong = 0;
  for (let i = 0; i < 8; i++) {
    const b = 1 << i;
    if (info(b, 0, 0).hw.caps2 !== b || info(0, b, 0).hw.flags !== b || status(0, 3, b, 0).ext.caps2 !== b) wrong++;
    if (info(b, 0, 0).hw.lowBattery || info(b, 0, 0).hw.blocked) wrong++;
    if (info(0, b, 0).hw.lowBattery !== (b === 1) || info(0, 0, b).hw.blocked !== (b === 1)) wrong++;
  }
  check('g2 capability and flag bits never leak into each other', wrong, 0);
  check('an a3 status claims nothing new', status(0xff).ext, null);
}
{
  const b64 = (...b) => Buffer.from(b).toString('base64');
  check('the set in the advert, however high', [1, 3, 4, 8, 12].map((n) => V.parseAdvSet(b64(255, 255, n))), [1, 3, 4, 8, 12]);
  check('anything else is "unknown", never a guess', [null, '', '!!', b64(255, 255), b64(255, 255, 0), b64(76, 0, 2)].map(V.parseAdvSet), Array(6).fill(null));
}

console.log('\n8. more than three sets');
{
  const S = await import('../src/ble/sets.ts');
  const { readFileSync } = await import('node:fs');
  // what a gate on set n puts in a status and in a heartbeat
  const bits = (n) => status((n & 7) << 4).caps.setNumber;
  const all = Array.from({ length: 16 }, (_, i) => i + 1);
  check('the whole number is read back for Sets 1-16', all.map((n) => S.wholeSet(bits(n), n)), all);
  check('before any heartbeat, the status alone', [S.wholeSet(bits(2), undefined), S.wholeSet(bits(2), null)], [2, 2]);
  check('a heartbeat that disagrees is not believed', S.wholeSet(bits(2), 5), 2);
  check('an a3 gate is caught before Set 4 is sent', S.gatesTooOld(4, { a: 8, b: 3 }), ['b']);
  check('but not for Set 3, nor two new gates on Set 8', [S.gatesTooOld(3, { a: 3 }), S.gatesTooOld(8, { a: 8, b: 8 })], [[], []]);
  check('a set neither gate has is caught too', S.gatesTooOld(9, { a: 8, b: 8 }), ['a', 'b']);
  check('the picker with only old sets is what it was', S.pickerSets([1, null, 3, 3]), [1, 2, 3]);
  check('and adds the others it sees, in order', S.pickerSets([12, 4, 4, null, 0]), [1, 2, 3, 4, 12]);
  const cols = all.slice(0, S.MAX_SETS).map(S.setColor);
  check('every set the Lab offers has its own colour', [new Set(cols).size, cols.includes(S.setColor(99))], [S.MAX_SETS, false]);
  const max = ['g1', 'g2'].map((g) => Number(/#define SET_MAX (\d+)/.exec(readFileSync(new URL(`../firmware/gate-${g}/gate-${g}.ino`, import.meta.url), 'utf8'))?.[1]));
  check('the app and both firmwares agree on the highest set', max, [S.MAX_SETS, S.MAX_SETS]);
}

{
  const { runFlag } = await import('../src/runs/flags.ts');
  check('which splits are ordinary, to be checked, or not a time at all', [4200, 100, 99, 52, 0, -49, -50, -3000, NaN].map(V.judgeSplit), ['ok', 'ok', 'check', 'check', 'check', 'check', 'no-sync', 'no-sync', 'no-sync']);
  check('labels', [runFlag('valid', null), runFlag('suspect', null), runFlag('suspect', '{bad'), runFlag('suspect', '{"falseStart":true}'), runFlag('valid', '{"falseStart":true}')],
    [null, 'Check this time', 'Check this time', 'Likely false start', null]);
}
{
  // A gate's own runs, saved without being asked for. Seconds in, runs out.
  const play = (...steps) => {
    const o = new V.StandaloneObserver();
    const out = [];
    o.onRun = (r) => out.push(r.splitMs);
    for (const [what, gate, s] of steps) {
      if (what === 'press') o.press(gate, s * 1000);
      else if (what === 'idle' || what === 'busy') o.gateSays(gate, what === 'busy', s * 1000);
      else if (what === 'app') o.reset();
      else if (what === 'gone') o.forget();
      else o.onBeam('break', gate, (s * 1e6) >>> 0, s * 1000);
    }
    return out;
  };
  const run = [['press', 1, 1], ['x', 1, 5], ['x', 2, 9]];
  check('press, gate 1, gate 2: saved', play(...run), [4000]);
  check('either direction', play(['press', 1, 1], ['x', 2, 5], ['x', 1, 9]), [4000]);
  check('no press, no run', play(['x', 1, 5], ['x', 2, 9]), []);
  check('the press that clears the result starts nothing', play(...run, ['press', 1, 20], ['x', 2, 25], ['x', 1, 30]), [4000]);
  check('the one after it does', play(...run, ['press', 1, 20], ['press', 1, 22], ['x', 1, 25], ['x', 2, 30]), [4000, 5000]);
  check('a press mid-run cancels it', play(['press', 1, 1], ['x', 1, 5], ['press', 1, 6], ['x', 2, 9]), []);
  check('a bounce is one press', play(['press', 1, 1], ['press', 1, 1.2], ['x', 1, 5], ['x', 2, 9]), [4000]);
  check('a run the phone armed is not saved twice', play(['press', 1, 1], ['app'], ['x', 1, 5], ['x', 2, 9]), []);
  check('a gate that says it stopped is believed after a second', play(['press', 1, 1], ['idle', 1, 2], ['idle', 1, 3.5], ['x', 1, 5], ['x', 2, 9]), []);
  check('but not on one report', play(['press', 1, 1], ['idle', 1, 2], ['busy', 1, 3.5], ['x', 1, 5], ['x', 2, 9]), [4000]);
  check('a lost link forgets everything', play(...run, ['gone'], ['press', 1, 20], ['x', 1, 25], ['x', 2, 30]), [4000, 5000]);
  {
    // Gates that say what they are doing (fw_ver 5). Seconds; [says, gate, when].
    const tell = (base, ...steps) => {
      const o = new V.StandaloneObserver();
      const out = [];
      o.onRun = (r) => out.push([r.button, r.totalMs, r.split1Ms, r.splitMs]);
      for (const [what, gate, s, at = s] of steps) {
        const us = (base + s * 1e6) % WRAP;
        if (what === 'x') o.onBeam('break', gate, us, at * 1000); else o.gateRun(gate, what, us, at * 1000);
      }
      return out;
    };
    for (const s of STARTS) {
      check(`from ${s}: button 2, from its go`, tell(s, ['go', 1, 2], ['x', 1, 2.5], ['x', 2, 6]), [[2, 4000, 500, 3500]]);
      check('  button 1', tell(s, ['armed', 1, 2], ['x', 1, 2.5], ['x', 2, 6]), [[1, 3500, null, 3500]]);
      check('  a crossing from before the go is not the run\'s', tell(s, ['go', 1, 2], ['x', 1, 1.9, 2.1], ['x', 1, 2.5], ['x', 2, 6]), [[2, 4000, 500, 3500]]);
    }
    check('stopped: nothing', tell(0, ['go', 1, 2], ['x', 1, 2.5], ['stopped', 1, 3], ['x', 2, 6]), []);
    check('the other gate stopping is not this one', tell(0, ['go', 1, 2], ['x', 1, 2.5], ['stopped', 2, 3], ['x', 2, 6]), [[2, 4000, 500, 3500]]);
    check('straight into the next run: no result to clear first', tell(0, ['go', 1, 2], ['x', 1, 2.5], ['x', 2, 6], ['go', 1, 20], ['x', 1, 21], ['x', 2, 25]), [[2, 4000, 500, 3500], [2, 5000, 1000, 4000]]);
    check('armed for 20 minutes is still armed', tell(0, ['armed', 1, 2], ['x', 1, 1200], ['x', 2, 1204]), [[1, 4000, null, 4000]]);
    check('a "stopped" that got lost: the go expires', tell(0, ['go', 1, 2], ['x', 1, 40], ['x', 2, 44]), []);
  }
  check('the gate gives up after 30 s, so nothing is saved', play(['press', 1, 1], ['x', 1, 5], ['x', 2, 40]), []);
}

console.log(failures ? `\n${failures} FAILED` : '\nall passed');
process.exit(failures ? 1 : 0);
