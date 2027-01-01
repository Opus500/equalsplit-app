// When the app tells a gate to beep, and when it must not.
//
//   node scripts/verify-beeps.mjs
//
// Runs src/ble/gateBeeps.ts with a fake clock, then checks that every way of finishing,
// arming and discarding a rep goes through it. The gate's half (loudness, the wait of a
// second, silence at the crossing) is in verify-firmware.mjs: beeps-*.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

if (!process.execArgv.includes('--experimental-transform-types')) {
  const r = spawnSync(process.execPath, ['--experimental-transform-types', '--no-warnings', ...process.argv.slice(1)], { stdio: 'inherit' });
  process.exit(r.status ?? 1);
}
await import('./_ts-resolve.mjs');
const { GateBeeps, FINISH_COPY_MS } = await import('../src/ble/gateBeeps.ts');

let failures = 0;
const check = (label, got, want = true) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failures++;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : `\n         got  ${JSON.stringify(got)}\n         want ${JSON.stringify(want)}`}`);
};
const CANCEL = 0, ARMED = 1, FINISH = 2, AT = 5, US = 123456;
function rig(kind = { 1: 'timed', 2: 'timed' }) {
  const w = { t: 1000, sent: [], timers: [], busy: false };
  w.b = new GateBeeps({
    send: (g, p, us) => w.sent.push(us === undefined ? [g, p] : [g, p, us]),
    buzzer: (g) => kind[g] ?? 'none',
    gateIds: [1, 2],
    busy: () => w.busy,
    now: () => w.t,
    later: (fn, ms) => w.timers.push({ at: w.t + ms, fn }),
  });
  w.pass = (ms) => {
    w.t += ms;
    for (const x of w.timers.filter((y) => y.at <= w.t)) x.fn();
    w.timers = w.timers.filter((y) => y.at > w.t);
  };
  return w;
}

console.log('1. what is sent');
{
  let w = rig();
  w.b.armed(1);
  check('armed goes once, to the start gate', w.sent, [[1, ARMED]]);
  w = rig();
  w.b.finished(2, US); w.pass(FINISH_COPY_MS);
  check('a saved run goes twice, to both gates, with the finish instant', w.sent, [[1, AT, US], [2, AT, US], [1, AT, US], [2, AT, US]]);
  w = rig({ 1: 'old', 2: 'old' });
  w.b.finished(2, US); w.pass(FINISH_COPY_MS);
  check('on b7 gates: the finish gate only, as that app did', w.sent, [[2, FINISH], [2, FINISH]]);
  w = rig({ 1: 'timed', 2: 'none' });
  w.b.finished(2, US);
  check('a v2 finish gate is left alone; the v3 start gate still beeps', w.sent, [[1, AT, US]]);
  w = rig({});
  w.b.finished(2, US); w.b.armed(2); w.pass(5000); w.b.cancelFinish();
  check('a gate with no buzzer (rev 2, or a3) is sent nothing at all', w.sent, []);
}
console.log('2. what stops it');
{
  let w = rig();
  w.b.finished(2, US); w.pass(50); w.b.cancelFinish(); w.pass(5000);
  check('discarded at once: a cancel to both, and no second copy', w.sent, [[1, AT, US], [2, AT, US], [1, CANCEL], [2, CANCEL]]);
  w = rig();
  w.b.finished(2); w.pass(500); w.b.cancelFinish();
  check('discarded later: a cancel', w.sent.at(-1), [2, CANCEL]);
  w = rig();
  w.b.finished(2); w.pass(5000); w.b.cancelFinish(); w.b.cancelFinish();
  check('long after it has played, nothing more is sent', w.sent.length, 4);
  w = rig();
  w.busy = true; w.b.finished(2); w.pass(5000);
  check('a save that lands after the next rep was armed is silent', w.sent, []);
  w = rig();
  w.b.finished(2); w.busy = true; w.pass(5000);
  check('a rep armed between the copies stops the second', w.sent.length, 2);
}
console.log('3. every path in the app uses it');
{
  const src = (p) => readFileSync(new URL(`../src/${p}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const prov = src('ble/V2Provider.tsx');
  const body = (name) => prov.slice(prov.indexOf(`const ${name} = useCallback(`)).split('\n  );\n')[0].split('\n  }, [')[0];
  check('Timer, drills and rep sets announce that they are armed',
    [/beeps\.armed\(START_ID\)/.test(body('arm')), /beeps\.armed\(config\.startGateId\)/.test(body('armDrill')), /beeps\.armed\(config\.gateId\)/.test(body('armRepeat'))], [true, true, true]);
  check('starting any rep drops the last finish beep', /beeps\.cancelFinish\(\)/.test(body('beginSensorWait')));
  // In each file the beep comes after saveRun() has resolved, never before.
  const after = (file, call, n) => {
    const parts = src(file).split('.then((runId) => {').slice(1).filter((x) => x.split('.catch(')[0].includes(call));
    check(`${file}: ${n} finish beep(s), each after the save`, [parts.length, src(file).split(call).length - 1], [n, n]);
  };
  after('screens/TimerScreen.tsx', 'finishBeep(r.finishGateId, r.finishUs)', 1); // commit(): both kinds of run go through it
  after('screens/DrillsScreen.tsx', 'finishBeep(run.finishGateId, run.finishUs)', 1);
  after('screens/RepeatsScreen.tsx', 'v2.finishBeep(rep.gateId, rep.closeUs)', 1);
  check('discarding a run drops its beep', /const discard = useCallback[\s\S]{0,300}cancelBeepRef\.current\(\)/.test(src('runs/PendingRunProvider.tsx')));
  const { DrillEngine, DRILL_SHUTTLE } = await import('../src/ble/drills.ts');
  const e = new DrillEngine({ ...DRILL_SHUTTLE, lockoutMs: 0 }); let run = null; e.onRun = (r) => { run = r; }; e.arm();
  e.onBeam('break', 1, 0, 0); e.onBeam('clear', 1, 1e5, 100); e.onBeam('break', 1, 3e6, 3000); e.onBeam('break', 1, 6e6, 6000);
  check('a shuttle finishes, and beeps, at gate 1', run?.finishGateId, 1);
}
console.log('4. the sound settings');
{
  const B = await import('../src/ble/beepSettings.ts');
  const V = await import('../src/ble/v2.ts');
  const fw = readFileSync(new URL('../firmware/gate-g2/gate-g2.ino', import.meta.url), 'utf8');
  const table = fw.slice(fw.indexOf('EV_DEFAULT[EV_COUNT] = {'), fw.indexOf('const Sound GO_BEFORE_B14'));
  check('the app and the gate agree on every default, in the same order',
    [...table.matchAll(/\{(\d+), (\d+), (\d)\}/g)].map((m) => [+m[1], +m[2], +m[3]]), B.BEEP_EVENTS.map((e) => [e.def.hz, e.def.ms, e.def.count]));
  const lim = (n) => +fw.match(new RegExp(`${n} = (\\d+)`))[1];
  check('and on the limits', [lim('SND_HZ_MIN'), lim('SND_HZ_MAX'), lim('SND_MS_MIN'), lim('SND_MS_MAX'), lim('SND_N_MAX')],
    [B.BEEP_LIMITS.hz.min, B.BEEP_LIMITS.hz.max, B.BEEP_LIMITS.ms.min, B.BEEP_LIMITS.ms.max, B.BEEP_LIMITS.count.max]);
  let bad = 0;
  for (const hz of [1000, 2050, 4000]) for (const ms of [30, 400, 1000]) for (const count of [1, 3, 5]) if (!B.sameSound(B.unpackSound(B.packSound({ hz, ms, count })), { hz, ms, count })) bad++;
  check('every corner survives packing', bad, 0);
  check('nonsense is not a sound', [0, 0xffffffff, 999 | (100 << 12) | (1 << 22)].map(B.unpackSound), [null, null, null]);
  const u = (v) => [v & 255, (v >>> 8) & 255, (v >>> 16) & 255, v >>> 24];
  const info = [0x22, 1, 2, 3, 0xff, 80, 0, 15, 0x40, 4, 0, 3, ...u(B.packSound({ hz: 3000, ms: 250, count: 4 }))];
  check('GATE_INFO carries one sound', V.parseV2Frame(new Uint8Array(info)).beep, { event: 3, sound: { hz: 3000, ms: 250, count: 4 } });
  check('an 11-byte one (b7, or a v2 board) carries none', V.parseV2Frame(new Uint8Array(info.slice(0, 11))).beep, null);
  check('FinishAt layout', Array.from(V.buildFinishAt(2, 0x04030201)), [0x39, 2, 5, 1, 2, 3, 4]);
  check('Test layout', Array.from(V.buildTryBeep(1, 7, { hz: 2000, ms: 300, count: 1 })), [0x39, 1, 23, ...u(B.packSound({ hz: 2000, ms: 300, count: 1 }))]);
  const read = (p) => readFileSync(new URL(`../src/${p}`, import.meta.url), 'utf8');
  check('Settings shows the controls, only when a gate has them, locked while timing',
    /\{hasBuzzer && v2\.beepGateIds\.length \? \(\s*<View/.test(read('screens/SettingsScreen.tsx')) && /\{beepsOpen \? <BeepSettings disabled=\{timingNow\} \/> : null\}/.test(read('screens/SettingsScreen.tsx')), true);
  check('in a section that starts closed and opens with one tap',
    /\[beepsOpen, setBeepsOpen\] = useState\(false\)/.test(read('screens/SettingsScreen.tsx')) && /onPress=\{\(\) => setBeepsOpen\(\(o\) => !o\)\}[\s\S]{0,400}Beep sounds</.test(read('screens/SettingsScreen.tsx')), true);
  const ui = read('components/BeepSettings.tsx');
  check('with beeps, length, pitch, default and reset',
    ['label="Beeps"', 'label="Length"', 'label="Pitch"', 'label="Use default"', 'label="Reset all beeps"'].map((x) => ui.includes(x)), Array(5).fill(true));
  check('every sound is a row with its own play button', /\{rows\.map\(/.test(ui) && /const rows = BEEP_ORDER\.filter\(/.test(ui) && /onPress=\{\(\) => v2\.testBeep\(e, shown\)\}/.test(ui) && /onPress=\{\(\) => toggle\(e\)\}/.test(ui), true);
  check('no exact numbers', /Fine tune|StepSlider|Exact/.test(ui), false);
  const snap = (steps, l) => { let wrong = 0; for (const st of steps) if (B.stepOf(steps, st.value) !== st || st.value % l.step || st.value < l.min || st.value > l.max) wrong++; return wrong; };
  check('each word sets a value that reads back as that word', [snap(B.LENGTH_STEPS, B.BEEP_LIMITS.ms), snap(B.PITCH_STEPS, B.BEEP_LIMITS.hz)], [0, 0]);
  check('the defaults in words', B.BEEP_EVENTS.map((e) => B.describeSound(e.def)),
    ['1 short beep', '1 short beep', '1 long beep', '2 short beeps', '1 long beep', '3 medium beeps', '1 short beep', '1 very long beep', '1 short beep']);
  check('the list holds every sound once, in the order they are heard', [[...B.BEEP_ORDER].sort((a, b) => a - b), B.BEEP_ORDER.slice(-3).map((e) => B.BEEP_EVENTS[e].label.split(': ')[1])],
    [B.BEEP_EVENTS.map((_, i) => i), ['“on your marks”', '“set”', 'GO']]);
  // An older gate never reports the ninth, and would be asked for it for ever.
  check('a gate is only asked about the sounds it has', [undefined, 4, 5].map(B.beepCountOf), [8, 8, 9]);
  check('an unusual pitch is mentioned', B.describeSound({ hz: 3500, ms: 80, count: 2 }), '2 short beeps, high');
}
console.log(failures ? `\nRESULT: ${failures} FAILURE(S)` : '\nRESULT: OK');
process.exitCode = failures ? 1 : 0;
