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
const CANCEL = 0, ARMED = 1, FINISH = 2;
function rig(buzzers = [1, 2]) {
  const w = { t: 1000, sent: [], timers: [], busy: false };
  w.b = new GateBeeps({
    send: (g, p) => w.sent.push([g, p]),
    hasBuzzer: (g) => buzzers.includes(g),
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
  w.b.finished(2); w.pass(FINISH_COPY_MS);
  check('a saved run goes twice, to the finish gate', w.sent, [[2, FINISH], [2, FINISH]]);
  w = rig([1]);
  w.b.finished(2); w.b.armed(2); w.pass(5000); w.b.cancelFinish();
  check('a gate with no buzzer (rev 2, or a3) is sent nothing at all', w.sent, []);
}
console.log('2. what stops it');
{
  let w = rig();
  w.b.finished(2); w.pass(50); w.b.cancelFinish(); w.pass(5000);
  check('discarded at once: a cancel, and no second copy', w.sent, [[2, FINISH], [2, CANCEL]]);
  w = rig();
  w.b.finished(2); w.pass(500); w.b.cancelFinish();
  check('discarded later: a cancel', w.sent.at(-1), [2, CANCEL]);
  w = rig();
  w.b.finished(2); w.pass(5000); w.b.cancelFinish(); w.b.cancelFinish();
  check('long after it has played, nothing more is sent', w.sent.length, 2);
  w = rig();
  w.busy = true; w.b.finished(2); w.pass(5000);
  check('a save that lands after the next rep was armed is silent', w.sent, []);
  w = rig();
  w.b.finished(2); w.busy = true; w.pass(5000);
  check('a rep armed between the copies stops the second', w.sent.length, 1);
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
  after('screens/TimerScreen.tsx', 'finishBeep(run.finishGateId)', 2);
  after('screens/DrillsScreen.tsx', 'finishBeep(run.finishGateId)', 1);
  after('screens/RepeatsScreen.tsx', 'v2.finishBeep(rep.gateId)', 1);
  check('discarding a run drops its beep', /const discard = useCallback[\s\S]{0,300}cancelBeepRef\.current\(\)/.test(src('runs/PendingRunProvider.tsx')));
  const { DrillEngine, DRILL_SHUTTLE } = await import('../src/ble/drills.ts');
  const e = new DrillEngine({ ...DRILL_SHUTTLE, lockoutMs: 0 }); let run = null; e.onRun = (r) => { run = r; }; e.arm();
  e.onBeam('break', 1, 0, 0); e.onBeam('clear', 1, 1e5, 100); e.onBeam('break', 1, 3e6, 3000); e.onBeam('break', 1, 6e6, 6000);
  check('a shuttle finishes, and beeps, at gate 1', run?.finishGateId, 1);
}
console.log(failures ? `\nRESULT: ${failures} FAILURE(S)` : '\nRESULT: OK');
process.exitCode = failures ? 1 : 0;
