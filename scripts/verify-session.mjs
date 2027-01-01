// The gate session: setting it up, noticing when it breaks, and reconnecting.
//
//   node scripts/verify-session.mjs
//
// Runs src/ble/bringup.ts, sessionWatch.ts and reconnect.ts against FAKE GATES that
// behave as the a3 firmware does: ids in RAM, a heartbeat every 5 s with an id and
// every 1 s without, a follower whose clock takes time to sync, and frames that can be
// lost. Time is simulated, so nothing here waits.
import { readFileSync } from 'node:fs';
import './_ts-resolve.mjs';

const { runBringUp } = await import('../src/ble/bringup.ts');
const { SessionWatch, LOST_AFTER_MS, OLD_CLOCK_MS } = await import('../src/ble/sessionWatch.ts');
const { reconnectLoop, onePerGate } = await import('../src/ble/reconnect.ts');

let failures = 0;
const check = (label, got, want = true) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failures++;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : `\n         got  ${JSON.stringify(got)}\n         want ${JSON.stringify(want)}`}`);
};

const A = '24:00:00:00:00:01';
const B = '24:00:00:00:00:02';

/** Two gates and a phone. `opts.at(t)` may change the world as time passes. */
function world({ gates = [A, B], display = [A], syncAt = 0, drop = () => false, swap = false, at } = {}) {
  const w = { t: 0, live: [...gates], ids: {}, status: {}, phases: [], alive: true, asks: 0, cleared: 0, log: [] };
  const later = [];
  w.deps = {
    alive: () => w.alive,
    liveMacs: () => [...w.live],
    status: (id) => w.status[id],
    clearStatuses: () => (w.status = {}),
    assign: async (map) => {
      for (const [id, mac] of Object.entries(map)) if (!drop('assign', w)) w.ids[mac] = Number(id);
      await w.deps.delay(150);
    },
    requestStatus: async () => {
      w.asks += 1;
      for (const mac of w.live) {
        if (!w.ids[mac] || drop('status', w)) continue;
        later.push([w.t + 40, () => (w.status[w.ids[mac]] = { hasDisplay: display.includes(mac), timeSynced: mac === A || w.t >= syncAt })]);
      }
    },
    clearQueue: async () => void (w.cleared += 1),
    pingSync: async () => {},
    setPhase: (p) => w.phases.push(p),
    log: (m) => w.log.push(m),
    swapRoles: () => swap,
    now: () => w.t,
    delay: async (ms) => {
      w.t += ms;
      at?.(w);
      for (let i = later.length - 1; i >= 0; i--) if (later[i][0] <= w.t) later.splice(i, 1)[0][1]();
    },
  };
  return w;
}

console.log('\n1. setting up');
{
  const w = world();
  check('two gates come up ready', await runBringUp(w.deps), 'ready');
  check('display gate is the start gate', w.ids, { [A]: 1, [B]: 2 });
  check('queues are cleared once', w.cleared, 1);
  check('and it does not dawdle: under 1.5 s when both are already synced', w.t < 1500);
}
{
  const w = world({ display: [B] });
  check('display on the higher MAC still starts there', [await runBringUp(w.deps), w.ids], ['ready', { [A]: 2, [B]: 1 }]);
}
{
  const w = world({ swap: true });
  await runBringUp(w.deps);
  check('swapped roles are honoured', w.ids, { [A]: 2, [B]: 1 });
}
{
  const w = world({ gates: [A] });
  check('one gate is partial, not an error', await runBringUp(w.deps), 'partial');
  check('and no id is handed out', w.ids, {});
}

console.log('\n2. a clock that syncs late');
{
  // Was: the flag was read once, then 12 s of waiting on a value nothing refreshed,
  // then six blind retries: 17 s to get ready for a follower synced after 1 s.
  const w = world({ syncAt: 1800 });
  check('ready', await runBringUp(w.deps), 'ready');
  check('both clocks seen as synced', w.status[2].timeSynced);
  check('within 2 s of the clock syncing', w.t < 3800);
}

console.log('\n3. lost frames');
{
  let n = 0;
  const w = world({ drop: (k) => k === 'status' && n++ < 2 });
  check('one lost status round is asked for again', await runBringUp(w.deps), 'ready');
}
{
  // The second (role) assignment is lost for one gate: it still holds its old id.
  let assigns = 0;
  const w = world({ display: [B], drop: (k) => k === 'assign' && ++assigns > 2 && assigns % 2 === 0 });
  const r = await runBringUp(w.deps);
  check('a gate that never took its role is not called ready', r === 'ready' && new Set(Object.values(w.ids)).size < 2, false);
}

console.log('\n4. the link drops during setup');
for (const cut of [100, 400, 900, 2500]) {
  const w = world({ syncAt: 9e9, at: (x) => x.t >= cut && (x.alive = false) });
  const r = await runBringUp(w.deps);
  const after = w.phases.at(-1);
  check(`cut at ${cut} ms: it stops, and does not announce a phase`, [r, after === 'ready' || after === 'error'], ['aborted', false]);
}

console.log('\n5. noticing a gate that has gone, or restarted');
const beats = (watch, from, to, every, mac, tick = () => {}) => {
  for (let t = from; t <= to; t += 500) {
    if ((t - from) % every === 0) watch.heartbeat(mac, t);
    tick(t);
  }
};
{
  const s = new SessionWatch();
  s.begin({ 1: A, 2: B }, 0);
  const seen = new Set();
  for (let t = 0; t <= 120000; t += 500) {
    if (t % 5000 === 0) { s.heartbeat(A, t); s.heartbeat(B, t); }
    if (t % 2000 === 0) seen.add(s.verdict(t).verdict);
  }
  check('two healthy gates are ok for two minutes', [...seen], ['ok']);
}
{
  const s = new SessionWatch();
  s.begin({ 1: A, 2: B }, 0);
  const log = [];
  for (let t = 0; t <= 40000; t += 500) {
    if (t % 5000 === 0) { s.heartbeat(A, t); if (t <= 5000) s.heartbeat(B, t); }
    if (t % 2000 === 0) { const v = s.verdict(t); if (log.at(-1)?.v !== v.verdict) log.push({ v: v.verdict, t, ids: v.ids }); }
  }
  check('finish gate switched off: asked first, then called lost', log.map((x) => x.v), ['ok', 'probe', 'lost']);
  check('it names the right gate', log.at(-1).ids, [2]);
  check('after 20 s of silence', log.at(-1).t - 5000 >= LOST_AFTER_MS && log.at(-1).t - 5000 <= LOST_AFTER_MS + 2000);
}
{
  const s = new SessionWatch();
  s.begin({ 1: A, 2: B }, 0);
  const seen = new Set();
  for (let t = 0; t <= 60000; t += 500) {
    if (t % 5000 === 0) s.heartbeat(A, t);
    if (t % 15000 === 0) s.heartbeat(B, t); // two of every three lost
    if (t % 2000 === 0) seen.add(s.verdict(t).verdict);
  }
  check('losing two heartbeats in three is weak signal, not a lost gate', seen.has('lost'), false);
}
{
  const s = new SessionWatch();
  s.begin({ 1: A, 2: B }, 0);
  beats(s, 3000, 8000, 5000, B);
  let found = null;
  beats(s, 14000, 20000, 1000, B, (t) => { if (t === 14000) s.heartbeat(A, t); const v = s.verdict(t); if (!found && v.verdict === 'restarted') found = { t, ids: v.ids }; });
  check('a battery swap (1 s heartbeats) is seen within 3 s', found && found.t <= 17000 && found.ids[0] === 2);
  s.begin({ 1: A, 2: B }, 21000);
  s.heartbeat(B, 21400); s.heartbeat(B, 22400);
  check('beats in flight when the id is given back do not count', s.verdict(23000).verdict, 'ok');
}
{
  const s = new SessionWatch();
  s.begin({ 1: A, 2: B }, 0);
  s.verdict(1000);
  check('waking a phone that slept 5 min does not report a lost gate', s.verdict(301000).verdict, 'ok');
  // the beats it slept through arrive together, then the next real ones
  for (let i = 0; i < 12; i++) { s.heartbeat(A, 301000 + i * 3); s.heartbeat(B, 301001 + i * 3); }
  s.heartbeat(B, 302800);
  check('nor a restarted one, when a minute of heartbeats lands at once', s.verdict(303000).verdict, 'ok');
}
/** Finish gate silent from 5 s, back at 40 s as `back(s, t)` says. Every verdict, in order. */
const goneAndBack = (back) => {
  const s = new SessionWatch();
  s.begin({ 1: A, 2: B }, 0);
  const log = [];
  for (let t = 0; t <= 60000; t += 500) {
    if (t % 5000 === 0) { s.heartbeat(A, t); if (t <= 5000) s.heartbeat(B, t); }
    if (t >= 40000) back(s, t, log.at(-1)?.v);
    if (t % 2000 === 0) { const v = s.verdict(t).verdict; if (log.at(-1)?.v !== v) log.push({ v, t }); }
  }
  return { log, s };
};
{
  const { log, s } = goneAndBack((w, t, v) => { if (t % 5000 === 0) w.heartbeat(B, t); if (v === 'probe') w.heardId(2, t); });
  check('a gate back in range still has its id: asked once, then ok, never "restarted"', log.slice(-3).map((x) => x.v), ['lost', 'probe', 'ok']);
  check('and it is no longer listed as lost', s.lostIds(), []);
}
{
  const { log } = goneAndBack((w, t) => { if (t % 1000 === 0) w.heartbeat(B, t); });
  check('a gate that comes back without its id is given it', log.map((x) => x.v).includes('restarted') && log.find((x) => x.v === 'restarted').t <= 43000);
}
{
  const { log } = goneAndBack((w, t) => { if (t % 3000 === 0) w.heartbeat(B, t); });
  check('even if most of its fast heartbeats are lost on the way', log.map((x) => x.v).includes('restarted') && log.find((x) => x.v === 'restarted').t <= 50000);
}
{
  const s = new SessionWatch();
  s.begin({ 1: A, 2: B }, 0);
  for (let t = 0; t <= 30000; t += 1000) { if (t % 5000 === 0) s.heartbeat(A, t); s.verdict(t); }
  s.begin({ 1: A, 2: B }, 30500);
  check('giving one gate its id back does not hide that the other is still gone', [s.lostIds(), s.verdict(31000).verdict], [[2], 'lost']);
  s.stop();
  check('setting up again (Retry) forgets the lost gate, so its return is noticed', s.lostIds(), []);
}
{
  const s = new SessionWatch();
  s.begin({ 1: B, 2: A }, 0);
  s.restarted([1], 5000);
  check('the gate that does not keep time restarting leaves the clocks trusted', s.trustsClocks(5000));
  s.restarted([2], 5000);
  s.begin({ 1: B, 2: A }, 5000);
  check('the one that does: "synced" is not believed for 10 s (a3 keeps the old clock)', [s.trustsClocks(5000 + OLD_CLOCK_MS - 1), s.trustsClocks(5000 + OLD_CLOCK_MS)], [false, true]);
}

console.log('\n6. reconnecting');
{
  let current = true, attached = null, released = null, tries = 0;
  const base = { isCurrent: () => current, attach: (d) => (attached = d), release: (d) => (released = d), sleep: async () => {} };
  check('it keeps trying until the gate answers', [await reconnectLoop({ ...base, connect: async () => { if (++tries < 4) throw new Error('x'); return 'gate'; } }), attached], ['attached', 'gate']);
  attached = null;
  const r = await reconnectLoop({ ...base, connect: async () => { current = false; return 'old gate'; } });
  check('Cancel (or another set) during an attempt wins over its late success', [r, attached, released], ['superseded', null, 'old gate']);
  current = true;
  // two attempts at one gate at the same time: a double tap, or Cancel then Connect
  const gate = { id: 'g' };
  let calls = 0, finish;
  const dial = onePerGate(() => { calls += 1; return new Promise((res, rej) => (finish = { res, rej })); });
  const both = [dial(gate), dial(gate)];
  finish.res(gate);
  check('two attempts at one gate make one connection', [(await Promise.all(both)).length, calls], [2, 1]);
  const first = dial(gate).catch(() => 'cancelled');
  const second = dial(gate);
  finish.rej(new Error('cancelled'));
  await first; await null; await null; await null;
  finish.res(gate);
  check('a cancelled attempt does not take the next one down with it', [await first, await second === gate, calls], ['cancelled', true, 3]);
  check('ten failures give up', await reconnectLoop({ ...base, connect: async () => { throw new Error('x'); } }), 'gave-up');
}

console.log('\n6b. why there is no gate');
{
  const { connectionNote: note } = await import('../src/ble/connectionNote.ts');
  check('Bluetooth off, and not allowed, each say so', [note('idle', 'PoweredOff', null), note('idle', 'Unauthorized', null)].map((n) => /off/.test(n) + '/' + /not allowed/.test(n)), ['true/false', 'false/true']);
  check('Bluetooth off outranks an old failure', /Bluetooth is off/.test(note('idle', 'PoweredOff', 'no-answer')));
  check('no answer says so', /did not answer/.test(note('idle', 'PoweredOn', 'no-answer')));
  check('quiet while busy, connected, at launch and after Disconnect', [note('scanning', 'PoweredOn', 'no-answer'), note('connected', 'PoweredOn', 'no-answer'), note('idle', 'Unknown', null), note('idle', 'PoweredOn', null)], [null, null, null, null]);
  const gp = readFileSync(new URL('../src/ble/GateProvider.tsx', import.meta.url), 'utf8').replace(/\r/g, '');
  check('each way of ending without a gate sets a reason', (gp.match(/setFailure\('no-answer'\)/g) ?? []).length, 2);
  check('a late link is hung up only if the newest choice is a different gate', /if \(wantedId\.current !== late\.id\) late\.cancelConnection/.test(gp) && (gp.match(/cancelConnection/g) ?? []).length === 3);
  const rel = gp.slice(gp.indexOf('const releaseHeld = ')).split('const disconnect')[0];
  check('the set list lets go of a link iOS still holds, never of the one in use', /linkSeq\.current !== seq \|\| deviceRef\.current\) return;[\s\S]*cancelConnection/.test(rel));
  check('every new attempt says which gate it wants, and Disconnect wants none', [(gp.match(/wantedId\.current = (d|target)\.id/g) ?? []).length, (gp.match(/wantedId\.current = null/g) ?? []).length], [2, 1]);
  const dis = gp.slice(gp.indexOf('const disconnect = ')).split('const readStatusNow')[0];
  check('Disconnect also stops a scan and its timer', /stopScan\(\)/.test(dis) && /clearTimeout\(scanTimer\.current\)/.test(dis));
  check('a new attempt or Disconnect clears it', (gp.match(/setFailure\(null\)/g) ?? []).length, 2);
  check('and it is on screen', /<Text style=\{styles\.connectNote\}>\{gate\.connectNote\}/.test(readFileSync(new URL('../src/components/SetControl.tsx', import.meta.url), 'utf8')));
}

console.log('\n7. the provider and screens use all this');
{
  const read = (p) => readFileSync(new URL(`../src/${p}`, import.meta.url), 'utf8').replace(/^\s*\/\/.*$/gm, '');
  const prov = read('ble/V2Provider.tsx');
  const body = (name) => { const i = prov.indexOf(`const ${name} = useCallback(`); return prov.slice(i, prov.indexOf('\n  const ', i + 10)); };
  for (const n of ['arm', 'armDrill', 'armRepeat', 'armRestRep']) check(`${n} stands every other engine down first`, /standDown\(\);/.test(body(n)));
  const sd = body('standDown');
  check('the note about a dropped rep ends when the next one starts', /setDroppedRep\(null\)/.test(sd));
  check('standDown covers all five engines', ['observerRef', 'engineRef', 'drillRef', 'restRef', 'repeatRef'].every((r) => sd.includes(`${r}.current.reset()`)));
  check('a running rep set is kept for review, not dropped', /setLastRepSet\(repeatRef\.current\.end\(/.test(sd));
  check('a dropped link ends the bring-up it belonged to', /connGen\.current \+= 1/.test(prov) && /alive: \(\) => connGen\.current === gen/.test(prov));
  check('a pair with a gate gone quiet is not set up again from scratch', /phase === 'partial' && Object\.keys\(idToMacRef\.current\)\.length >= 2\) return/.test(prov));
  check('"synced" goes through the restart rule for every engine', /timeSynced && watchRef\.current\.trustsClocks\(atMs\)/.test(prov) && !/setSynced\(f\.gateId, f\.caps/.test(prov) && /watchRef\.current\.restarted\(which/.test(prov));
  check('a clock that syncs late is asked about', /timeSynced,?\)?\s*\)\s*\{\s*job = requestStatus/.test(prov.replace(/\s+/g, ' ')) || /!statusesRef\.current\[id\]!\.timeSynced/.test(prov));
  for (const f of ['TimerScreen', 'DrillsScreen']) {
    const src = read(`screens/${f}.tsx`);
    check(`${f} says when a dropped link ended the rep`, /droppedRep\?\.kind/.test(src) && /'Connection lost\. Run not timed\.'/.test(src));
    check(`${f} names a finish gate that goes quiet mid-run`, /lostFinishNote\(v2\.gates/.test(src));
    check(`${f} says which gate stopped answering (gateBar.ts, run in verify-reachable)`, /gateHelp\(/.test(src));
  }
  check('Repeats cannot start on a gate with no id', /disabled=\{!canTime\}/.test(read('screens/RepeatsScreen.tsx')));
  const tm = read('screens/TimerScreen.tsx');
  check('a time the gates could not agree on is never saved', (tm.match(/judged === 'no-sync'\) \{\s*withhold\(\);\s*return;/g) ?? []).length, 3);
  check('and leaves no clock behind that looks like a result', /const withhold = useCallback\(\(\) => \{\s*setShown\(null\);\s*setLiveMs\(0\);/.test(tm));
  check('a run to be checked is saved as suspect, on all three paths', [/status: r\.flag \? 'suspect' : 'valid'/.test(tm), /status: judged === 'check' \? 'suspect' : 'valid'/.test(read('screens/DrillsScreen.tsx')), /status: judged === 'ok' \? 'valid' : 'suspect'/.test(prov)], [true, true, true]);
  check('the number on screen is the number saved', /ms: r\.totalMs,/.test(tm) && /totalMs: r\.totalMs,/.test(tm));
  // g2 only
  check('standDown also stops a pending start signal', /signalRef\.current\.state !== 'idle'\) callOffSignalRef\.current\(\)/.test(sd) && /signalRef\.current\.reset\(\)[\s\S]*buildStartSignal\(GATE_ID_ALL, 0, 0\)/.test(body('callOffSignal')));
  check('a new start drops the copies of an old cancel before it sends anything', (() => { const b = prov.slice(prov.indexOf('const startSignal = useCallback(')); return b.indexOf('endCountdown()') > 0 && b.indexOf('endCountdown()') < b.indexOf('sendThrice('); })());
  check('the countdown ends with the link', /endCountdownRef\.current\(\);\s*signalRef\.current\.reset\(\);/.test(prov));
  check('button 2 runs are saved once: by the Timer, with its athlete, and never with a second beep', /if \(run\.button === 2\) return;/.test(prov) && /run\.button !== 2 \|\| standaloneSavedRef\.current === run\) return/.test(tm) && /beep: false/.test(tm));
  check('a start waiting on the sensors dies with the link', /armTokenRef\.current \+= 1;\s*setArmPending\(false\);\s*const cut/.test(prov));
  check('ARM is refreshed for as long as a rep runs', /phase !== 'ready' && !sessionActive/.test(prov));
  check('a lost gate takes its battery and sensor flags with it', /setHw\(\(prev\) => Object\.fromEntries/.test(prov));
  check('distance sliders are locked during a start signal', /v2\.signalState !== 'idle' \|\|\s*v2\.armPending;/.test(read('screens/SettingsScreen.tsx')));
  check('the reconnect loop is the tested one', /reconnectLoop<Device>/.test(read('ble/GateProvider.tsx')));
}

console.log(failures ? `\n${failures} FAILED` : '\nall passed');
process.exit(failures ? 1 : 0);
