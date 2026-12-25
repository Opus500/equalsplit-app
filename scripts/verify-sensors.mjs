// Nothing is armed on a slow sensor.
//
//   node scripts/verify-sensors.mjs
//
// Runs src/ble/sensorGate.ts against fake gates with a fake clock, then checks that
// V2Provider sends every way of starting a rep through it. The gate's half (when it says
// it is ready, and STARTING on its own display) is in verify-firmware.mjs: ready-flags, b1-*.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

if (!process.execArgv.includes('--experimental-transform-types')) {
  const r = spawnSync(process.execPath, ['--experimental-transform-types', '--no-warnings', ...process.argv.slice(1)], { stdio: 'inherit' });
  process.exit(r.status ?? 1);
}
await import('./_ts-resolve.mjs');

const { unprovenGates, slowGates, waitForSensors, sensorMessage, SENSOR_WAIT_MS } = await import('../src/ble/sensorGate.ts');
const C = await import('../src/ble/v2constants.ts');

let failures = 0;
const check = (label, got, want = true) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failures++;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : `\n         got  ${JSON.stringify(got)}\n         want ${JSON.stringify(want)}`}`);
};

const B5 = C.CAP2_ARM | C.CAP2_LUNA_LOWPOWER | C.CAP2_TIMING_ACK;
const B4 = C.CAP2_ARM | C.CAP2_LUNA_LOWPOWER;
const g = (flags = 0, timing = true, caps2 = B5) => ({ hwRev: 3, caps2, flags, timing, batteryPct: null, batteryMv: null, lowBattery: false, fwVer: 4, blocked: false });
const now = 100000;
const both = { 1: now, 2: now };

console.log('\n1. which gates are proved to be at full speed');
check('both awake, both know a rep is starting', unprovenGates({ 1: g(), 2: g() }, both, now), []);
check('one asleep', unprovenGates({ 1: g(), 2: g(C.GI_LUNA_LOW) }, both, now), [2]);
check('one still waking', unprovenGates({ 1: g(C.GI_LUNA_WAKING), 2: g() }, both, now), [1]);
check('awake, but has not heard the rep is starting: it may be about to sleep', unprovenGates({ 1: g(), 2: g(0, false) }, both, now), [2]);
check('a build before b5 cannot say that, so its speed is enough', unprovenGates({ 1: g(0, false, B4) }, { 1: now }, now), []);
check('and is not enough when it is slow', unprovenGates({ 1: g(C.GI_LUNA_LOW, false, B4) }, { 1: now }, now), [1]);
check('a gate that gave up on power saving is still held to its flags', unprovenGates({ 1: g(C.GI_LUNA_WAKING, true, C.CAP2_ARM) }, { 1: now }, now), [1]);
check('good news 7 s old proves nothing', unprovenGates({ 1: g(), 2: g() }, { 1: now, 2: now - 7000 }, now), [2]);
check('a gate the app lost contact with is not ready', unprovenGates({ 1: g() }, both, now), [2]);
check('two a3 or a4 gates hold nothing', unprovenGates({}, {}, now), []);
check('a rep set on gate 1 does not wait for gate 2', unprovenGates({ 1: g(), 2: g(C.GI_LUNA_LOW) }, both, now, [1]), []);
check('an armed rep is only taken away by a gate that SAYS it is slow', [slowGates({ 1: g(), 2: g(0, false) }), slowGates({ 1: g(), 2: g(C.GI_LUNA_WAKING) }), slowGates({ 2: g(C.GI_LUNA_LOW) }, [1])], [[], [2], []]);

console.log('\n2. waiting');
async function run(at, cancelAt = Infinity) {
  let t = 0;
  const w = await waitForSensors({ unproven: () => at(t), current: () => t < cancelAt, now: () => t, delay: async (ms) => void (t += ms) });
  return { ...w, t };
}
{
  let r = await run(() => []);
  check('sensors already awake: no wait', [r.result, r.t], ['ready', 0]);
  r = await run((t) => (t < 107 ? [1, 2] : []));
  check('awake after 107 ms: ready by 120 ms', [r.result, r.t], ['ready', 120]);
  r = await run((t) => (t < 2100 ? [2] : []));
  check('one lost message, repeated 2 s later, is not a failure', r.result, 'ready');
  r = await run(() => [2]);
  check('never: it gives up at 2.5 s, NOT ready, and names the gate', [r.result, r.gates, r.t], ['slow', [2], SENSOR_WAIT_MS]);
  r = await run((t) => (t < SENSOR_WAIT_MS ? [1, 2] : [1]));
  check('one of two is still not ready', [r.result, r.gates], ['slow', [1]]);
  r = await run(() => [1], 300);
  check('Cancel ends the wait and arms nothing', [r.result, r.t], ['cancelled', 300]);
  // Every way it can go, at every moment: "ready" only ever comes with nothing unproven.
  let wrong = 0;
  for (let ready = 0; ready <= 4000; ready += 10) {
    const x = await run((t) => (t >= ready ? [] : [1]));
    if ((x.result === 'ready') !== (ready <= SENSOR_WAIT_MS) || (x.result === 'ready' && x.t < ready)) wrong++;
  }
  check('401 wake times: never "ready" before the sensor is', wrong, 0);
}

console.log('\n3. what the coach reads');
{
  const m = sensorMessage([2], 'not-started', 1);
  check('it names the gate', [m.title, /^The finish gate’s sensor has not confirmed full speed, so the time could be wrong\. Nothing was timed\./.test(m.body)], ['Not started', true]);
  check('the start gate', /^The start gate’s sensor/.test(sensorMessage([1], 'not-started', 1).body));
  check('or both', /^The sensors on both gates have not.*turn both gates off and on\.$/.test(sensorMessage([1, 2], 'not-started', 1).body));
  check('a stopped rep says nothing was saved', [sensorMessage([1], 'stopped', 1).title, /nothing was saved/.test(sensorMessage([1], 'stopped', 1).body)], ['Rep stopped', true]);
}

console.log('\n4. every start goes through it');
{
  const prov = readFileSync(new URL('../src/ble/V2Provider.tsx', import.meta.url), 'utf8').replaceAll('\r\n', '\n').replace(/^\s*\/\/.*$/gm, '');
  const body = (name) => { const i = prov.indexOf(`const ${name} = useCallback(`); return prov.slice(i, prov.indexOf('\n  const ', i + 10)); };
  const wait = body('afterSensorsReady');
  check('nothing says "arming anyway"', /arming anyway/.test(prov), false);
  check('the rep starts in two places only: already proved, or proved while waiting', [(wait.match(/fn\(\);/g) ?? []).length,
    /if \(proven\) \{\s*setArmPending\(false\);[^\n]*\s*fn\(\);\s*return;/.test(wait), /if \(r\.result === 'ready'\) \{\s*pushLog\([^\n]*\s*fn\(\);\s*return;/.test(wait)], [2, true, true]);
  check('otherwise the coach is told, with a retry', /sayNotReady\(r\.gates, 'not-started', retry\);/.test(wait));
  check('the message is an alert with Try again', /Alert\.alert\(m\.title, m\.body, retry \? \[[^\]]*'Try again', onPress: retry/.test(prov));
  check('Try again waits for the sensors again', /else afterSensorsReady\(fn, label, need\);/.test(wait));
  check('and does not arm on a dead link', /if \(!connectedRef\.current\) Alert\.alert\('Not connected'/.test(wait));
  for (const [pub, gated] of [['arm', 'armGated'], ['armCompare', 'armCompareGated'], ['armDrill', 'armDrillGated'], ['armRepeat', 'armRepeatGated']]) {
    check(`${pub} is the waiting one`, prov.includes(`\n    ${pub}: ${gated},`) && body(gated).includes('afterSensorsReady('));
  }
  check('so is the start signal', /\n    startSignal,/.test(prov) && body('startSignal').includes('afterSensorsReady('));
  const rest = body('armRestRepNow');
  check('a rest rep is stopped when its sensor does not prove itself', /cancelRestRep\(\);[\s\S]*sayNotReady\(r\.gates, 'stopped', null\)/.test(rest));
  check('and one crossed before that is not saved', /if \(dropRestRepRef\.current\(rep\.gateId\)\) \{[^}]*return;\s*\}[\s\S]*setLastRestRep\(rep\)/.test(prov));
  check('a sensor that slows before the athlete starts stands the rep down', /if \(!waitingForStart\) return;[\s\S]{0,200}slowGates\(hw, armNeedRef\.current\)[\s\S]{0,200}standDown\(\);/.test(prov));
  check('every beam-started engine counts as waiting', ["engineState === 'armed'", "drillState === 'armed'", "repeatState === 'armed'", "signalState === 'waiting'"].every((x) => prov.slice(prov.indexOf('const waitingForStart ='), prov.indexOf('const waitingForStart =') + 200).includes(x)));
  check('a B1 run is not logged from a crossing the gate ignored', /observer\.state !== 'armed' \|\| !slowGates\(hwRef\.current\)\.length/.test(prov));
}

console.log(failures ? `\n${failures} FAILED` : '\nall passed');
process.exit(failures ? 1 : 0);
