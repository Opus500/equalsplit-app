// Can a coach actually GET to it?
//
//   node scripts/verify-reachable.mjs
//
// This exists because the same failure has now shipped twice, and both times the
// logic was verified and the way in was not.
//
//   9ca6340  An Unlabelled chart page that could be swiped to and never displayed:
//            the pager clamped to series.length while the page COUNT was
//            series.length + 1, so landing on it set the page and an effect pulled
//            it straight back. Found by audit.
//   fa89edd  A recording feature with twelve green assertions over its rules and no
//            button in the pane a coach with no clip is looking at. Found on device,
//            by the person who could not find it.
//
// Neither was a subtle defect. Both were total: the code was correct, the suite was
// green, and the feature did not exist as far as anyone using the app could tell.
// A test that proves a rule fires says nothing about whether anything can fire it.
//
// So there are two halves here, and the split matters.
//
//   PART 1 is AUTOMATIC and cannot be forgotten. It walks the import graph from
//   App.tsx and fails on any screen or component nothing renders. A new screen wired
//   to nothing fails the moment it is written — nobody has to remember to add a
//   check, which is the whole point, because remembering is exactly what failed.
//
//   PART 2 is DECLARED, because no graph walk can know that "Record a rep" belongs
//   in the empty state rather than merely somewhere in the file. Every user-facing
//   way IN gets an entry. Adding one is three lines; the cost of not having one is
//   above.
//
// Reads source as text, like verify-theme. That is deliberate: it is checking what
// someone can reach, not what a render happens to produce today.

import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join, dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const SRC = join(ROOT, 'src');

/**
 * The file with its COMMENTS REMOVED, for any claim about prose.
 *
 * This file has now been bitten three times by guards matching the very comment
 * that explains the thing they assert: an ordering check that a comment mentioning
 * createRecorder() failed, an absence check for "BLE protocol", and a mutation that
 * survived because the phrase it removed from the UI still appeared in the note above
 * it. A claim about what the app SAYS has to read the code alone.
 */
const code = (abs) =>
  read(abs)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((l) => !/^\s*(\/\/|\*)/.test(l))
    .join('\n');

let failures = 0;
const check = (label, got, want) => {
  const g = JSON.stringify(got);
  const w = JSON.stringify(want);
  const ok = g === w;
  if (!ok) failures++;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : `\n         got  ${g}\n         want ${w}`}`);
};
const truthy = (label, v) => check(label, !!v, true);

/** Line endings normalised at read. A guard that stops matching does not fail
 *  loudly — it passes — and git hands these files over with CRLF on Windows. */
const read = (abs) => readFileSync(abs, 'utf8').replace(/\r\n/g, '\n');

const rel = (abs) => relative(ROOT, abs).replace(/\\/g, '/');

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (/\.tsx?$/.test(p)) out.push(p);
  }
  return out;
}

/** Resolve a relative import the way Metro does, extensionless. */
function resolveImport(fromFile, spec) {
  if (!spec.startsWith('.')) return null;
  const base = resolve(dirname(fromFile), spec);
  for (const cand of [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx')]) {
    if (existsSync(cand) && statSync(cand).isFile()) return cand;
  }
  return null;
}

const importsOf = (text) =>
  [...text.matchAll(/(?:from|import)\s+['"](\.[^'"]+)['"]/g)].map((m) => m[1]);

// --------------------------------------------------------------- the graph

/**
 * Everything the running app can actually load, from the root inwards.
 *
 * App.tsx, not index.ts, because index.ts only registers the root component. If a
 * second entry point ever appears it belongs in this list, and forgetting it would
 * show up as a wave of false orphans rather than as silence.
 */
const ENTRY = join(ROOT, 'App.tsx');

const reachable = new Set();
{
  const queue = [ENTRY];
  while (queue.length) {
    const f = queue.pop();
    if (reachable.has(f)) continue;
    reachable.add(f);
    for (const spec of importsOf(read(f))) {
      const target = resolveImport(f, spec);
      if (target) queue.push(target);
    }
  }
}

/** Component names a file exports — default or named, PascalCase only. */
function exportedComponents(text, path) {
  const names = new Set();
  for (const m of text.matchAll(/export\s+(?:default\s+)?function\s+([A-Z]\w*)/g)) names.add(m[1]);
  for (const m of text.matchAll(/export\s+const\s+([A-Z]\w*)\s*[:=]/g)) names.add(m[1]);
  // `export default function Foo` is caught above; a bare `export default Foo`
  // still names the component it re-exports.
  for (const m of text.matchAll(/export\s+default\s+([A-Z]\w*)\s*;/g)) names.add(m[1]);
  // A default-exported screen may be anonymous at the export site and named only by
  // its file. Metro imports it by whatever the importer calls it, which by
  // convention here is the filename.
  const base = path.split(/[\\/]/).pop().replace(/\.tsx?$/, '');
  if (/export\s+default\s+function\s*\(/.test(text) && /^[A-Z]/.test(base)) names.add(base);
  return [...names];
}

console.log('\n1. EVERY SCREEN AND COMPONENT IS RENDERED BY SOMETHING');
{
  // The automatic half. Not a list anyone maintains — the set is whatever is on
  // disk, so a new file is covered the moment it exists.
  //
  // A file counts as mounted when some OTHER reachable file contains `<Name`. Not
  // "is imported": the Unlabelled page was imported, and the recording sheet would
  // have been too. Rendering is the claim worth making.
  const files = walk(SRC).filter((p) => /[\\/](screens|components)[\\/]/.test(p));

  /**
   * Deliberately unmounted, with the reason. An entry here is a DECISION on record;
   * an orphan without one is a failure. Empty today, and it should stay hard to add
   * to — "we will wire it up later" is what both of the shipped bugs were.
   */
  const ALLOWED_ORPHANS = {};

  const jsxIndex = new Map();
  for (const f of reachable) jsxIndex.set(f, read(f));

  const orphans = [];
  for (const f of files) {
    const names = exportedComponents(read(f), f);
    if (!names.length) continue;
    const mountedBy = [...jsxIndex.entries()].filter(
      ([other, text]) => other !== f && names.some((n) => new RegExp(`<${n}[\\s/>]`).test(text)),
    );
    if (mountedBy.length) continue;
    if (ALLOWED_ORPHANS[rel(f)]) continue;
    orphans.push(`${rel(f)} exports ${names.join(', ')} and nothing renders it`);
  }
  check('nothing on disk is stranded', orphans, []);

  // And the walk itself has to be working. If ENTRY stopped resolving imports this
  // block would pass by finding nothing, which is the vacuous-guard failure again.
  truthy('the import graph actually walked', reachable.size > 20);
  truthy('and reached the deepest leaves', [...reachable].some((p) => /video[\\/]timing\.ts$/.test(p)));
}

console.log('\n2. EVERY WAY IN IS WHERE A COACH WOULD LOOK');
{
  // The declared half. A graph walk can prove the recording sheet is mounted; it
  // cannot know the button belongs in the pane shown when there is no clip yet —
  // which is exactly the state the feature was reported missing from.
  //
  // `where` slices the region before searching, so a control elsewhere in the same
  // file cannot satisfy the claim. That slice is the assertion.
  const ENTRY_POINTS = [
    {
      what: 'Record a rep',
      file: 'screens/VideoMarkScreen.tsx',
      where: ['{!clip ? (', '      ) : ('],
      control: /onPress=\{\(\) => setRecordOpen\(true\)\}/,
      label: /Record a rep/,
    },
    {
      what: 'Import a clip',
      file: 'screens/VideoMarkScreen.tsx',
      where: ['{!clip ? (', '      ) : ('],
      control: /onPress=\{pick\}/,
      label: /Import a clip/,
    },
    {
      what: 'the Video tab itself',
      file: '../App.tsx',
      where: ['<View style={[styles.tabBar, { paddingBottom: tabBarBottomPad(insets) }]}>', '</View>'],
      control: /onPress=\{\(\) => setTab\('video'\)\}/,
      label: /label="Video"/,
    },
    {
      what: 'the Videos pane, beside Mark',
      file: 'screens/VideoTab.tsx',
      where: ['<View style={styles.switch}>', '</View>'],
      control: /onPress=\{\(\) => setPane\('library'\)\}/,
      label: /label="Videos"/,
    },
    // The second way in, once a clip is already loaded. Without these the only
    // route back to the camera is finishing or discarding whatever is on screen —
    // reachable in the graph sense, unreachable in the sense that matters.
    {
      what: 'Share log, in Diagnostics',
      file: 'screens/DebugScreen.tsx',
      where: ['<View style={styles.titleRow}>', '<PruneTestDataModal'],
      control: /onPress=\{\(\) => void shareEventLog\(\)\}/,
      label: /Share log/,
    },
    {
      what: 'Record another rep, with a clip loaded',
      file: 'screens/VideoMarkScreen.tsx',
      where: ['<View style={[styles.swapRow, wide && styles.controlsInnerWide]}>', '</View>'],
      control: /onPress=\{\(\) => setRecordOpen\(true\)\}/,
      label: /Record another rep/,
    },
    {
      what: 'Import a different clip, with a clip loaded',
      file: 'screens/VideoMarkScreen.tsx',
      where: ['<View style={[styles.swapRow, wide && styles.controlsInnerWide]}>', '</View>'],
      control: /onPress=\{pick\}/,
      label: /Import a different clip/,
    },
    // HISTORY AND SETTINGS LEFT THE TAB BAR. Six tabs was two past what fits, and
    // neither is reached for mid-rep. Both now live in the same corner of the same
    // screen, which is what keeps it one pattern instead of two.
    {
      what: 'History, from the Roster header',
      file: 'screens/RosterScreen.tsx',
      where: ['<View style={styles.titleRow}>', '</View>' + String.fromCharCode(10) + '      </View>'],
      control: /onPress=\{onOpenHistory\}/,
      label: /History<\/Text>/,
    },
    {
      what: 'Settings, from the same header',
      file: 'screens/RosterScreen.tsx',
      where: ['<View style={styles.titleRow}>', '</View>' + String.fromCharCode(10) + '      </View>'],
      control: /onPress=\{onOpenSettings\}/,
      label: /accessibilityLabel="Settings"/,
    },
    {
      what: 'Diagnostics, from Settings',
      file: 'screens/SettingsScreen.tsx',
      where: ['{devVisible ? (', '</Section>'],
      control: /onPress=\{onOpenDebug\}/,
      label: /Diagnostics/,
    },
  ];

  for (const e of ENTRY_POINTS) {
    const text = read(join(SRC, e.file));
    const from = text.indexOf(e.where[0]);
    const to = from === -1 ? -1 : text.indexOf(e.where[1], from + e.where[0].length);
    if (from === -1 || to === -1) {
      check(`${e.what}: the region it lives in still exists`, { from, to }, 'both found');
      continue;
    }
    const region = text.slice(from, to);
    truthy(`${e.what} is present where a coach looks`, e.control.test(region));
    truthy(`${e.what} is labelled as itself`, e.label.test(region));
  }
}

console.log('\n3. A SHEET HANDS BACK WHAT IT WAS OPENED FOR');
{
  // A third flavour of the same failure: a way in that works and a way OUT that
  // drops the result. The coach films a rep, the sheet closes, and nothing arrives —
  // no error, no clip on screen, and a file sitting in Videos that looks like a bug.
  //
  // Moved here from verify-capture, which had grown its own reachability block. Two
  // homes for "can you get to it" is how one of them ends up not being read.
  const mark = read(join(SRC, 'screens', 'VideoMarkScreen.tsx'));

  truthy('the marking screen imports the camera sheet', /import \{ VideoRecordModal.*\} from '\.\/VideoRecordModal'/.test(mark));
  truthy('mounts it against the flag the button sets', /<VideoRecordModal[\s\S]{0,200}visible=\{recordOpen\}/.test(mark));
  truthy('can close it again', /onCancel=\{\(\) => setRecordOpen\(false\)\}/.test(mark));
  truthy('and does something with what it produces', /onRecorded=\{\(r\) => void onRecorded\(r\)\}/.test(mark));

  // MOUNTED OUTSIDE THE BRANCH IT IS OPENED FROM. Inside the empty state, the sheet
  // unmounts the instant a recording lands and setClip flips the branch — taking
  // itself down mid-dismissal. Compared by position rather than matched against
  // prose spanning two lines, which is what it did first and what CRLF broke.
  truthy(
    'and is mounted outside the branch it is opened from',
    mark.lastIndexOf('</ScrollView>') < mark.indexOf('<VideoRecordModal'),
  );
}

console.log('\n4. AND A DESTINATION THAT EXISTS CAN BE DISPLAYED');
{
  // The OTHER way this fails, and the one that shipped first. The Unlabelled page
  // was mounted, was in the right place, and had a control that reached it — and a
  // clamp effect pulled the pager back the instant it arrived, because the clamp
  // counted series while the pager counted series plus the appended page.
  //
  // Text cannot prove a clamp is right. What it can do is pin the two numbers to the
  // SAME expression, which is the shape the bug had: two counts that must agree,
  // written independently, agreeing until an athlete had one real drill.
  const detail = read(join(SRC, 'components', 'AthleteDetail.tsx'));
  truthy('the pager has one page count', /const pageCount = series\.length \+ \(hasUnlabeled \? 1 : 0\)/.test(detail));
  truthy('and the clamp uses it rather than series.length', /if \(page > pageCount - 1\)/.test(detail));
  check('no clamp counts series directly any more', /page > series\.length/.test(detail), false);
}

console.log('\n5. WHAT A COACH MEETS, AND WHAT A REVIEWER MUST NOT');
{
  // The mirror of the rest of this file. Everywhere else asks whether a feature has
  // a way IN; this asks whether things that should be out of the way actually are.
  // Written for App Store submission, where a live button for a mode that cannot be
  // set up reads as an unfinished app rather than as a work in progress.
  const settings = read(join(SRC, 'screens', 'SettingsScreen.tsx'));
  const timer = read(join(SRC, 'screens', 'TimerScreen.tsx'));

  // DEV MODE IS NOT THE FIRST THING IN SETTINGS ANY MORE. It was a labelled switch
  // at the top — the most discoverable control on the screen — and turning it on
  // replaces clean results with raw values and opens Diagnostics.
  truthy('developer mode renders only once unlocked', /\{devVisible \? \(/.test(settings));
  truthy('and the unlock is a tap count on the version row',
    /onPress=\{\(\) => setVersionTaps\(\(n\) => n \+ 1\)\}/.test(settings));
  truthy('with a count high enough to be deliberate', /const DEV_UNLOCK_TAPS = ([7-9]|1[0-9]);/.test(settings));
  // Already on must stay visible, or dev mode could never be switched off again.
  truthy('an already-on dev mode shows its own switch',
    /const devVisible = devMode \|\| versionTaps >= DEV_UNLOCK_TAPS;/.test(settings));

  // THE TIMER SPEAKS v2 AND NOTHING ELSE. The screen that used to be here armed
  // with opcode 0x01 and waited for STATE/GO/FINISH — a surface the firmware on
  // every unit deleted in July. Nothing on it could work, and it was the Timer
  // tab for every fresh install. There must be no v1 arm anywhere a coach can
  // reach. (Mode 1 | Mode 2 above the time is the v2 engine's: see StartChoice.)
  check('the Timer sends no v1 opcode', /gate\.(arm1|arm2|startSequence|goNow)\b/.test(timer), false);
  check('and reads no v1 characteristic', /gateStatus|readStatusNow|readLastResultNow|lastResult/.test(timer), false);
  check('and listens for no v1 event', /Evt\.|GateState\./.test(timer), false);
  truthy('it arms the v2 engine', /v2\.arm\(\)/.test(timer));
  check('the v1 arm buttons are gone', /Arm \(Mode [12]\)|Mode-1/.test(timer), false);
  truthy('the button says what a coach would say', /'Arm gate'/.test(timer));

  // A FAILED SAVE MUST STILL SPEAK, in the words Modes already uses. The raw trace
  // goes behind dev mode; the message saying the run was not written does not.
  truthy('the raw timer trace is dev-only', /\{devMode && dbg \? <Text/.test(timer));
  truthy('but a failed save is told to everyone', /\{note \? <Text/.test(timer));
  truthy('in the words Modes uses', /could not be saved to history/.test(timer));
  truthy('and so is an unsynced rep, in the same words',
    /The two gates were not in sync for that rep, so its time was not saved\./.test(timer));

  // A PLACEHOLDER URL IS A REJECTION. This shipped as example.com behind a TODO.
  check('the donate link is not a placeholder', /example\.com/.test(settings), false);
  truthy('and is a real destination', settings.includes('https://www.zeffy.com/'));

  // VERSION NUMBERS ARE OURS. A coach has no use for a BLE protocol number, and it
  // read as diagnostics sitting under the app version in About.
  // AGAINST THE MARKUP, not the file. The comment explaining this removal contains
  // the words it claims are gone, which is the same trap the ordering guards hit.
  check('About no longer states the BLE protocol',
    /label="BLE protocol"/.test(settings), false);
  truthy('and Diagnostics reports it instead',
    /proto app v\$\{PROTO_VERSION\}/.test(read(join(SRC, 'screens', 'DebugScreen.tsx'))));

  // The gate session line spoke in engine versions and state-machine phases.
  for (const f of ['DrillsScreen.tsx', 'TimerScreen.tsx']) {
    const src = read(join(SRC, 'screens', f));
    check(`${f} does not show an engine version`, /v2 · \{v2\.phase/.test(src), false);
    truthy(`${f} says what to do in the shared words`, /gateHelp\(\{ link: gate\.status, phase: v2\.phase, gates: v2\.gates \}\)/.test(src));
  }


  // A RUN THAT BELONGS TO NOBODY. History is the only screen that can change a
  // run's athlete, and the roster is organised BY athlete — so an unattributed run
  // appears under no one, which is exactly the run most likely to need fixing. The
  // chain that leads a coach to it is asserted end to end, because every link is
  // useless without the others: a count with no route is a nag, and a route with no
  // count is never taken.
  const roster = read(join(SRC, 'screens', 'RosterScreen.tsx'));
  truthy('the roster counts runs that belong to nobody', /countUnassignedRuns\(\)/.test(roster));
  truthy('and re-counts when History closes, not once on mount',
    /\}, \[historyOpen\]\);/.test(roster));
  truthy('the count is on the way in to History', /\{orphans > 0 \? \([\s\S]{0,200}orphanBadge/.test(roster));
  truthy('and says in words what it wants done',
    /saved without an athlete/.test(code(join(SRC, 'screens', 'RosterScreen.tsx'))));
  const hist = read(join(SRC, 'screens', 'HistoryScreen.tsx'));
  truthy('History says WHICH sessions hold them', /item\.unassignedCount > 0/.test(hist));
  truthy('and can still filter to them inside a session', /'Unassigned'/.test(hist));
  truthy('and History is the only screen that can reassign a run',
    /updateRunAthlete\(editing\.id/.test(hist));

  // FOUR TABS. The two that left must not still be there.
  const app = read(join(ROOT, 'App.tsx'));
  check('History is not a tab', /label="History"/.test(app), false);
  // FOUR LABELS, PINNED. A tab bar is the one place where a name is the whole
  // interface, and "Drills" collided with the Timer's drill LABEL — two different
  // things a coach would call the same word.
  for (const [label, id] of [['Timer', 'timer'], ['Modes', 'drills'], ['Roster', 'roster'], ['Video', 'video']]) {
    truthy(`the ${label} tab is there and named itself`,
      new RegExp(`label="${label}"[\\s\\S]{0,60}setTab\\('${id}'\\)`).test(app));
  }
  check('no tab is still called Drills', /label="Drills"/.test(app), false);
  check('Settings is not a tab', /label="Settings"/.test(app), false);
  truthy('and the overlay stack knows what closing Diagnostics returns to',
    /onBack=\{\(\) => setOverlay\('settings'\)\}/.test(app));
  truthy('with the dev-mode fallback following it there',
    /if \(!devMode && overlay === 'debug'\) setOverlay\('settings'\);/.test(app));
  truthy('and History reloading because it is OPEN, not because it is selected',
    /<HistoryScreen isActive onBack=/.test(app));

  // THE WAY OUT OF DEV MODE COMES BEFORE WHAT IT REVEALS. Turning it on inserts
  // four sections, and the toggle used to sit after them — so the switch that turns
  // it off was below everything it had just added. Reported from device as being
  // unable to turn it off at all. Read from the CODE, since the comment explaining
  // this names both sections.
  {
    const only = code(join(SRC, 'screens', 'SettingsScreen.tsx'));
    // The calibration sections it once revealed are gone with the v1 Timer; what
    // it reveals now is the way into Diagnostics, and that still sits under it.
    truthy('the dev-mode switch comes before the thing it reveals',
      only.indexOf('title="Developer mode"') < only.indexOf('Diagnostics &amp; v2 Lab'));
    check('there is no engine to choose', /Timing engine|useV2Engine|use_v2_engine/.test(only), false);
    check('and no reaction calibration to tune', /Reaction latency|Reaction correction|Measured latency|reactionOffsetMs/.test(only), false);
    // The unlock stays at the bottom, on the version row, so the toggle is now
    // ABOVE what unlocks it. That is the trade: findable when on, which is what
    // was reported broken. The version row says where it went.
    truthy('and the unlock says where the switch appeared',
      /Developer mode is at the top of Settings/.test(only));
  }

  // ONE LINE, AND SILENCE MEANS READY. The bar shows a green dot and no words only when two
  // gates are up and synced, so every other state must produce words. Run, not read: a
  // one-gate session once claimed two, and nothing on screen could contradict it.
  {
    const { gateStatus, gateHelp } = await import('../src/ble/gateBar.ts');
    const g = (role, timeSynced = true, lost = false) => ({ role, timeSynced, lost });
    const both = [g('start'), g('finish')];
    check('two synced gates are ready, in silence', gateStatus({ link: 'connected', phase: 'ready', gates: both }),
      { tone: 'ready', text: null, retry: false });
    let silent = 0;
    let helpless = 0;
    for (const link of ['idle', 'scanning', 'connecting', 'reconnecting', 'connected']) {
      for (const phase of ['idle', 'discovering', 'assigning', 'syncing', 'ready', 'partial', 'error']) {
        for (const gates of [[], [g('start')], both, [g('start'), g('finish', false)], [g('start'), g('finish', true, true)]]) {
          const isReady = link === 'connected' && phase === 'ready' && gates.length === 2 && gates.every((x) => x.timeSynced);
          const st = gateStatus({ link, phase, gates });
          if (!isReady && (st.tone === 'ready' || !st.text)) silent++;
          if (!isReady && !gateHelp({ link, phase, gates })) helpless++;
        }
      }
    }
    check('every other state says something', silent, 0);
    check('and says what to do', helpless, 0);
    const lost = { link: 'connected', phase: 'partial', gates: [g('start'), g('finish', true, true)] };
    check('a gate that stopped answering is named, with Retry', gateStatus(lost),
      { tone: 'busy', text: 'Finish gate not answering', retry: true });
    truthy('and the help names it too', /finish gate is on/.test(gateHelp(lost)));

    const bar = code(join(SRC, 'components', 'SetControl.tsx'));
    check('one status dot', (bar.match(/styles\.statusDot/g) || []).length, 1);
    check('no screen has a second status line, or a ping',
      ['DrillsScreen.tsx', 'TimerScreen.tsx', 'RepeatsScreen.tsx'].filter((f) =>
        /SessionLine|sessionLabel|Both gates ready|ping/.test(code(join(SRC, 'screens', f)))), []);
    truthy('Retry and Cancel stay on the line',
      /onPress=\{v2\.bringUp\}/.test(bar) && /onPress=\{gate\.disconnect\}/.test(bar));
    truthy('the menu button is there, 48pt, and opens the menu',
      /accessibilityLabel="Gate options"/.test(bar) && /menuBtn: \{ minWidth: 48, minHeight: 48/.test(bar) && /if \(!connected\) openSets\(\);[\s\S]{0,120}setView\('menu'\);\s*setOpen\(true\)/.test(bar));
    truthy('Choose set is in it', /onPress=\{onChooseSet\}[\s\S]{0,160}Choose set</.test(bar) && /onChooseSet=\{\(\) => setView\('sets'\)\}/.test(bar));
    truthy('and Disconnect', /onPress=\{onDisconnect\}[\s\S]{0,160}Disconnect</.test(bar) && /onDisconnect=\{\(\) => \{\s*setOpen\(false\);\s*gate\.disconnect\(\);/.test(bar));
    check('in one modal, so the set list never presents over a closing menu', (bar.match(/<Modal /g) || []).length, 1);
    for (const f of ['screens/DrillsTab.tsx', 'screens/TimerScreen.tsx']) truthy(`${f} shows the bar`, /<SetControl ref=\{setsRef\} \/>/.test(code(join(SRC, f))));
    // NOTHING CONNECTS TO A SET THE COACH DID NOT PICK: another set may be on nearby.
    check('no default set to connect to', ['ble/GateProvider.tsx', 'components/SetControl.tsx'].filter((f) => /quickConnect|last_gate_id/.test(code(join(SRC, f)))), []);
    truthy('the big button opens the set list', /ref, \(\) => \(\{ chooseSet: openSets \}\)/.test(bar));
    for (const f of ['TimerScreen.tsx', 'DrillsScreen.tsx', 'RepeatsScreen.tsx']) {
      const src = code(join(SRC, 'screens', f));
      truthy(`${f}: with nothing connected the main button is Choose set`,
        /const noGate = gate\.status === 'idle';/.test(src) && /noGate \? \([\s\S]{0,500}setsRef\.current\?\.chooseSet\(\)[\s\S]{0,400}disabled=\{!gate\.adapterOn\}|noGate \? \([\s\S]{0,200}label="Choose set"/.test(src) && /Choose set/.test(src));
    }
    const tabSrc = code(join(SRC, 'screens', 'DrillsTab.tsx'));
    check('Modes hands its set list to both kinds of screen', (tabSrc.match(/onChooseSet=\{chooseSet\}/g) || []).length, 2);
  }

  // THE TIME IS ON SCREEN ONCE, with Share and Discard under it. The JUST RECORDED row was
  // the only place "Repeats with rest" showed a time, so that screen has its own number now.
  {
    const act = code(join(SRC, 'components', 'RunActions.tsx'));
    truthy('Discard is offered only for the run on screen', /runId != null && state\.pending\?\.runId === runId/.test(act));
    truthy('and names it for a screen reader', /accessibilityLabel=\{`Discard \$\{describe\(mine\)\}`\}/.test(act));
    truthy('both buttons are 48pt', /btn: \{\s*minHeight: 48/.test(act));
    for (const f of ['TimerScreen.tsx', 'DrillsScreen.tsx', 'RepeatsScreen.tsx']) {
      const src = code(join(SRC, 'screens', f));
      truthy(`${f}: Share and Discard sit under the time`, src.indexOf('styles.timer') > 0 && src.indexOf('<RunActions') > src.indexOf('styles.timer'));
      truthy(`${f}: a discarded time leaves the screen`, /onDiscard=\{\(\) => \{\s*setDiscarded\(true\);\s*set(LiveMs\(0|LastRep\(null|Shown\(null)\);/.test(src));
      check(`${f}: no JUST RECORDED row, no "saved" line`, /DiscardBar|JUST RECORDED|setDbg\(`saved|tap Run again/.test(src), false);
      truthy(`${f}: still offers the discard window after a save`, /\.then\(\(runId\) => \{[\s\S]*offerRun\(\{\s*runId/.test(src));
    }
    const rep = code(join(SRC, 'screens', 'RepeatsScreen.tsx'));
    truthy('a rest rep shows its time even if the save fails', rep.indexOf('setLastRep({ ...shown, runId: null })') > 0 &&
      rep.indexOf('setLastRep({ ...shown, runId: null })') < rep.indexOf('saveRun({'));
  }

  // TODAY'S RUNS, from the Timer.
  {
    const t = code(join(SRC, 'screens', 'TimerScreen.tsx'));
    const tr = code(join(SRC, 'components', 'TodayRuns.tsx'));
    truthy('the Timer has the row, above its main button', t.indexOf('<TodayRuns onOpenHistory={onOpenHistory} />') > 0 &&
      t.indexOf('<TodayRuns') < t.indexOf('<Btn'));
    truthy('it opens the list', /setOpen\(true\)/.test(tr) && /<SheetHost visible=\{open\}/.test(tr));
    truthy('which links to the full History', /onOpenHistory\(\);[\s\S]{0,260}Open full History/.test(tr) &&
      /<TimerScreen onOpenHistory=\{\(\) => setOverlay\('history'\)\} \/>/.test(code(join(ROOT, 'App.tsx'))));
    const db = code(join(SRC, 'db', 'database.ts'));
    const fnBody = (name) => { const i = db.indexOf(`export async function ${name}`); return db.slice(i, db.indexOf('\n}', i)); };
    truthy('and keeps up with saves and deletes', /onRunsChanged\(load\)/.test(tr) && /runsChanged\(\)/.test(fnBody('saveRun')) && /runsChanged\(\)/.test(fnBody('deleteRun')));
    check('it changes nothing itself', /deleteRun|updateRun|saveRun/.test(tr), false);
  }

  // THE ROSTER COUNTS, one per line.
  truthy('athletes and lineup are two lines',
    /styles\.countMain\}>[\s\S]{0,120}<\/Text>\s*<Text style=\{styles\.countSub\}>\{inQueue\.size\} in today/.test(code(join(SRC, 'screens', 'RosterScreen.tsx'))));

  // NO MODAL MOUNTS ALREADY OPEN, anywhere in src/.
  //
  // A modal host that mounts in the presented state asks UIKit to present during the
  // same commit that creates it, before the host has been laid out. When that
  // presentation is dropped you get a modal window with no content: invisible, eating
  // every touch, and undismissable because the backdrop was never laid out either.
  // Reported from device as History freezing when a run was tapped — and the run
  // editor was the ONLY place in the app doing this, against five modals on the same
  // screen that toggle `visible` on an always-mounted host and all work.
  //
  // Swept rather than pinned to one file, because the next one would look reasonable
  // in isolation too.
  {
    const offenders = [];
    // walk() returns ABSOLUTE paths — joining SRC again is how this first failed.
    for (const abs of walk(SRC)) {
      if (!/\.tsx$/.test(abs)) continue;
      if (/<Modal\s+visible(?![\w=])/.test(code(abs))) {
        offenders.push(abs.slice(abs.indexOf('src')));
      }
    }
    check('no modal is mounted already open', offenders, []);
  }

  // NO SHEET PRESENTS FROM INSIDE ANOTHER PRESENTED SHEET.
  //
  // iOS presents one modal at a time. A second request from inside the first is
  // DROPPED, and what it leaves behind is a modal window with no content: invisible,
  // swallowing every touch, and undismissable because its backdrop was never laid out.
  // Reported from device as the run editor's "assign athlete" doing nothing, and then
  // History being impossible to leave.
  //
  // SIX places did this, and a hand-written list of them missed one — which is the
  // argument for sweeping. Anything rendered inside a presented region must say
  // `embedded`, which is what tells SheetHost to render into the host already up
  // rather than ask for another.
  {
    // THE EXEMPTION IS A PROPERTY, NOT A LIST OF NAMES. UIKit genuinely stacks PAGE
    // SHEETS — presenting one from another is the card stack seen all over iOS, and it
    // works. What does not work is a transparent overlay presented over an existing
    // presentation, which is what froze History. So a component that presents a page
    // sheet may nest; everything else must embed.
    const presentsPageSheet = new Set();
    for (const abs of walk(SRC)) {
      if (!/\.tsx$/.test(abs)) continue;
      const src = code(abs);
      // A literal, or an expression that chooses between opaque styles by width —
      // AthleteDetail is full screen on an iPad and a page sheet on a phone. Both
      // stack; the thing that does not is a transparent overlay.
      if (!/presentationStyle=(?:"pageSheet"|\{[^}]*'pageSheet'[^}]*\})/.test(src)) continue;
      for (const m of src.matchAll(/export function (\w+)/g)) presentsPageSheet.add(m[1]);
    }
    truthy('the page-sheet exemption found something to exempt', presentsPageSheet.size > 0);
    truthy('and still covers the athlete page now that its style is chosen by width',
      presentsPageSheet.has('AthleteDetailModal'));

    // WHO OWNS A SHEET, read from the files rather than guessed from the NAME. The
    // first version matched tags ending in "Modal", so RenameDrillPrompt — a sheet
    // opened from inside the drill picker, which is itself opened from inside the run
    // editor — was invisible to it, and a mutation removing its guard survived. A
    // naming convention is not a property.
    // PER COMPONENT, not per file: a file holding a sheet also holds plain views,
    // and crediting all of them flagged <Row> and <PreviewLine> as sheets. Each
    // declaration owns the text up to the next one, which is enough because these
    // components are top level and sequential.
    const sheetOwners = new Set();
    const regions = [];
    for (const abs of walk(SRC)) {
      if (!/\.tsx$/.test(abs)) continue;
      const src = code(abs);
      const decls = [...src.matchAll(/function (\w+)/g)];
      for (let k = 0; k < decls.length; k += 1) {
        const from = decls[k].index;
        const to = k + 1 < decls.length ? decls[k + 1].index : src.length;
        const body = src.slice(from, to);
        regions.push([decls[k][1], body]);
        if (/<Modal|<SheetHost/.test(body)) sheetOwners.add(decls[k][1]);
      }
    }
    truthy('sheet owners were found by reading, not by naming', sheetOwners.size > 3);
    // AND OWNERSHIP IS TRANSITIVE. NoteWithMore never writes <SheetHost>; it renders
    // <LearnMore>, which does. Read literally, a <NoteWithMore> placed inside a
    // Modal would pass this sweep and present a second sheet on device. So anything
    // that renders a sheet owner is one, to a fixpoint.
    for (let grew = true; grew; ) {
      grew = false;
      for (const [name, body] of regions) {
        if (sheetOwners.has(name)) continue;
        for (const m of body.matchAll(/<([A-Z]\w*)\b/g)) {
          if (sheetOwners.has(m[1])) {
            sheetOwners.add(name);
            grew = true;
            break;
          }
        }
      }
    }
    truthy('a wrapper around a sheet counts as a sheet', sheetOwners.has('NoteWithMore'));

    const nested = [];
    for (const abs of walk(SRC)) {
      if (!/\.tsx$/.test(abs)) continue;
      const where = rel(abs);
      const src = code(abs);
      for (const [open, closeTag] of [['<Modal', '</Modal>'], ['<SheetHost', '</SheetHost>']]) {
        let i = src.indexOf(open);
        while (i !== -1) {
          // AFTER the opening tag, or a host matches itself and every host reads as
          // nested inside one.
          const bodyFrom = src.indexOf('>', i) + 1;
          const j = src.indexOf(closeTag, bodyFrom);
          const region = j === -1 ? src.slice(bodyFrom) : src.slice(bodyFrom, j);
          for (const m of region.matchAll(/<([A-Z]\w*)\b([^>]*)>/g)) {
            const tag = m[1];
            const attrs = m[2];
            if (!sheetOwners.has(tag)) continue;
            if (/\bembedded\b/.test(attrs)) continue;
            if (presentsPageSheet.has(tag)) continue;
            nested.push(where + ': <' + tag + '> inside a presented sheet, without embedded');
          }
          i = src.indexOf(open, i + 1);
        }
      }
    }
    check('no sheet presents from inside another sheet', nested, []);

    // AND AN EMBEDDED SHEET IS A DIRECT CHILD OF ITS HOST.
    //
    // A Modal is positioned against the window wherever it sits in the tree. An
    // embedded sheet fills its PARENT, so where it is written is where it appears.
    // The rename prompt was left buried inside the picker's card, was laid out
    // against the card's box rather than the screen, and its confirm button's label
    // was clipped out of the squeezed frame — reported as a button with no text.
    {
      const dp = code(join(SRC, 'components', 'DrillPicker.tsx'));
      // A ROW STYLE MUST NOT BE REUSED IN A COLUMN. `flex: 1` splits a row; in a
      // column it is flexBasis 0 on the main axis, so the control's HEIGHT collapses
      // to its padding and the label is clipped out — a blue box with no text. This
      // repo has had that bug twice now (9428397, and the run editor's Done button),
      // so the base style carries no flex and the row usages ask for the split.
      const histCode = code(join(SRC, 'screens', 'HistoryScreen.tsx'));
      check('the button base does not assume a row', /rmBtn: \{ flex: 1/.test(histCode), false);
      truthy('and the row usages ask for the split themselves',
        (histCode.match(/styles\.rmBtnFill/g) || []).length === 2);
      // AND THE EDITOR RE-READS THE ROW rather than patching its snapshot: it shows
      // the athlete NAME, which is resolved from the row, so setting only the id left
      // the old name on screen until the run was closed and reopened.
      truthy('a reassign re-reads the run from the database',
        /const rows = await refreshRuns\(\);[\s\S]{0,120}setEditing\(rows/.test(histCode));
      truthy('and so does a drill change',
        (histCode.match(/setEditing\(rows/g) || []).length === 2);

      truthy('the rename sheet is outside the card it was opened from',
        dp.indexOf('</KeyboardAvoidingView>') < dp.indexOf('<RenameDrillPrompt'));
    }
  }

  // AND THE ONE HOST THAT DECIDES. If SheetHost stops honouring `embedded`, every call
  // site above goes back to presenting and nothing else would notice.
  {
    // code(), not read(): a comment explaining the rule sits between the branch and
    // the line that implements it, and a window measured in characters counted it.
    const host = code(join(SRC, 'components', 'SheetHost.tsx'));
    truthy('an embedded sheet renders without presenting',
      /if \(embedded\) \{[\s\S]{0,220}absoluteFill/.test(host));
    truthy('and a root one still presents', /<Modal visible=\{visible\}/.test(host));
  }

  // WHAT A GLOVED THUMB HAS TO HIT, at a track, one-handed.
  //
  // Apple's floor is 44pt and these are the controls that get pressed during a
  // session, so they are held to 48. Sizes drift downward under layout pressure and
  // nothing else notices, which is what this is for — it reads the style values
  // rather than trusting a comment next to them.
  {
    // No regex for the lookup: the style key is found by string search and the body
    // taken to its closing brace. A generated pattern was the first attempt and its
    // escapes did not survive being written, which failed silently as 'not found'.
    const boxOf = (file, key) => {
      const src = code(join(SRC, file));
      const at = src.indexOf(key + ': {');
      if (at === -1) return null;
      const close = src.indexOf('}', at);
      const body = src.slice(at, close);
      const num = (prop) => {
        const i = body.indexOf(prop + ':');
        if (i === -1) return null;
        const v = parseInt(body.slice(i + prop.length + 1).trim(), 10);
        return Number.isFinite(v) ? v : null;
      };
      const h = num('minHeight') || num('height');
      if (h) return h;
      const pv = num('paddingVertical');
      // ~18pt for the line of label text these all contain.
      return pv === null ? null : pv * 2 + 18;
    };

    const MID_REP = [
      ['screens/TimerScreen.tsx', 'tagBar'],
      ['screens/DrillsScreen.tsx', 'tagBar'],
      ['screens/VideoMarkScreen.tsx', 'markBtn'],
      ['screens/VideoRecordModal.tsx', 'rate'],
      ['screens/RepeatsScreen.tsx', 'ivMerge'],
      ['screens/RepeatsScreen.tsx', 'ivDrop'],
      ['components/SetControl.tsx', 'tapTarget'],
      ['components/UpNextStrip.tsx', 'undoBtn'],
      // The lineup a wide screen shows under the readout: tapped from a gate too.
      ['components/LineupList.tsx', 'row'],
    ];
    const small = [];
    for (const [file, key] of MID_REP) {
      const box = boxOf(file, key);
      if (box === null) small.push(`${file}:${key} — style not found`);
      else if (box < 48) small.push(`${file}:${key} is ${box}pt, under 48`);
    }
    check('every mid-rep control is at least 48pt', small, []);

    // The corner exits and the row icons: a BOX, not hitSlop. Slop cannot be seen,
    // half of it falls off the screen edge where these live, and overlapping slop
    // makes neighbouring controls steal each other's taps.
    const hist = code(join(SRC, 'screens', 'HistoryScreen.tsx'));
    truthy('the exits have a real box', /backBtn: \{ paddingVertical: 1[2-9]/.test(hist));
    truthy('and both use it', (hist.match(/style=\{styles\.backBtn\}/g) || []).length === 2);
    check('no exit relies on hitSlop', /hitSlop=\{10\}>\s*<Text style=\{styles\.back\}/.test(hist), false);
    truthy('the row icons are a real box too', (boxOf('screens/HistoryScreen.tsx', 'rowIcon') || 0) >= 44);
    check('and no longer overlap each other', /hitSlop=\{8\}[\s\S]{0,40}styles\.rowIcon/.test(hist), false);
  }

  // The tab bar: the most-pressed control in the app.
  {
    const app = code(join(ROOT, 'App.tsx'));
    truthy('the tab bar target is 48pt', /tab: \{ flex: 1, alignItems: 'center', paddingVertical: 15 \}/.test(app));
    truthy('with the bar top padding moved into it rather than added on top',
      /paddingTop: 0,/.test(app));
  }

  // A badge that reads `set ?` is indistinguishable from something broken.
  const setctl = read(join(SRC, 'components', 'SetControl.tsx'));
  check('the set badge has no shrug state', /'set \?'/.test(setctl), false);
  truthy('it names the state instead', /SET UNKNOWN/.test(setctl));
  // THE SCREEN IS NOT THE MANUAL. A copy pass before submission found the app
  // explaining itself in the main view — a six-line accuracy paragraph under every
  // clip, the probe trace beside it, protocol state names in the Timer's status
  // line, M-numbers on History rows, "B1" and "event stream" in the one Settings
  // section a coach sees. None of it is cut; it moves behind Learn more or dev mode.
  // Every claim here reads code(), not prose, because each of these words still
  // appears in the comment that explains its removal.
  {
    const mark = code(join(SRC, 'screens', 'VideoMarkScreen.tsx'));
    truthy('the video accuracy caveat is one line with a Learn more',
      /<NoteWithMore\s+note="Video timing is not gate-accurate/.test(mark));
    truthy('and the sheet still carries the body-part figure', /\$\{BODY_PART_BIAS_MS\}ms on its own/.test(mark));
    truthy('and the whole-frame claim', /whole frame, the worst case, not a statistical spread/.test(mark));
    check('no accuracy paragraph remains in the main view', /styles\.caveat/.test(mark), false);
    truthy('the probe trace is dev-only', /\{devMode && perf \? <Text/.test(mark));
    check('and is no longer joined into the facts line', /describeClip\(clip\.bytes, duration\),\s*perf,/.test(mark), false);

    const record = code(join(SRC, 'screens', 'VideoRecordModal.tsx'));
    check('the camera note does not narrate the post-check', /it is the file that decides/.test(record), false);
    truthy('that fact moved to the marking sheet', /it is the file that decides/.test(mark));

    const timerCode = code(join(SRC, 'screens', 'TimerScreen.tsx'));
    // The session line, not a protocol state name, is what the Timer says about
    // the gates — the same words as Modes.
    check('the Timer prints no protocol state name', /STATE_NAME/.test(timerCode), false);
    // The button says what to tap, so nothing repeats it above.
    check('no line that repeats the button', ['TimerScreen.tsx', 'DrillsScreen.tsx'].filter((f) => /Tap Arm gate|Arm when the athlete/.test(code(join(SRC, 'screens', f)))), []);
    // The Lab is the recovery tool for a stranded gate. A coach is never sent there.
    truthy('the recovery pointer is dev-only', /if \(help\) return devMode && phase === 'partial' \? `\$\{help\} Or use Diagnostics → v2 Lab\.` : help;/.test(timerCode));
    check('and the shared words never point at the Lab', /Lab|Diagnostics/.test(code(join(SRC, 'ble', 'gateBar.ts'))), false);
    check('the split caption does not name the engine', /v2 engine/.test(timerCode), false);

    // The same trace/notice split the Timer got, on the other two screens that save.
    for (const f of ['DrillsScreen.tsx', 'RepeatsScreen.tsx']) {
      const src = code(join(SRC, 'screens', f));
      truthy(`${f}: the raw trace is dev-only`, /\{devMode && dbg \? <Text/.test(src));
      truthy(`${f}: but a failed save is told to everyone`, /\{note \? <Text/.test(src));
      truthy(`${f}: in words rather than an exception`, /could not be saved to history/.test(src));
    }
    truthy('an unsynced drill rep says so in plain words',
      /The two gates were not in sync for that rep, so its time was not saved\./.test(code(join(SRC, 'screens', 'DrillsScreen.tsx'))));
    check('the drill hint no longer mentions the session',
      /a drill needs the session up/.test(code(join(SRC, 'screens', 'DrillsScreen.tsx'))), false);

    const repeats = code(join(SRC, 'screens', 'RepeatsScreen.tsx'));
    truthy('the rest-rep explanation is one line with a Learn more', /<NoteWithMore\s+note=\{`Tap Start rep;/.test(repeats));
    truthy('and the sheet keeps the hand-timing figure', /HAND_START_ERROR_MS\}ms of hand-timing error/.test(repeats));
    truthy('the lap-repair explanation is one line with a Learn more', /<NoteWithMore\s+note="Join merges/.test(repeats));
    truthy('and the sheet keeps what End here does', /discards the final split and ends the set at the previous crossing/.test(repeats));

    const tab = code(join(SRC, 'screens', 'DrillsTab.tsx'));
    truthy('the Modes tab header says MODE', /<Text style=\{styles\.kicker\}>MODE<\/Text>/.test(tab));
    truthy('and so does its picker', /<Text style=\{styles\.cardTitle\}>Mode<\/Text>/.test(tab));

    const hist = code(join(SRC, 'screens', 'HistoryScreen.tsx'));
    check('History rows do not print a mode number', /<Text style=\{styles\.runMode\}>M\{item\.mode\}/.test(hist), false);
    truthy('they name the mode', /<Text style=\{styles\.runMode\}>\{modeLabel\(item\.mode\)\}/.test(hist));
    truthy('and so does the average', /modeLabel\(\[\.\.\.modeSet\]\[0\]\)/.test(hist));
    check('the reaction caption does not abbreviate the gates', /G1→G2/.test(hist), false);
    truthy('a hand-started run says so in a word a coach uses', /styles\.handTag\}>hand-started</.test(hist));

    const settingsCode = code(join(SRC, 'screens', 'SettingsScreen.tsx'));
    // Runs started with a gate's own button are always saved, so there is nothing to switch on.
    check('no switch for button-started runs', ['screens/SettingsScreen.tsx', 'settings/SettingsProvider.tsx', 'ble/V2Provider.tsx'].filter((f) => /logStandalone|Runs started at the gate/.test(code(join(SRC, f)))), []);
    check('About does not name the radio protocol', /ESP-NOW/.test(settingsCode), false);
    truthy('but still says the phone is out of the timing path', /phone is never in the timing path/.test(settingsCode));

    // ONE TIMER, NOTHING CHOOSES IT. Every gating rule ever written on this line
    // picked the dead v1 screen for somebody — the toggle alone for a fresh install,
    // the dev-mode guard the day dev mode went off. The firmware has no v1 surface;
    // there is no fallback to gate.
    const appCode = code(join(ROOT, 'App.tsx'));
    truthy('the Timer tab renders the Timer unconditionally',
      // code() strips the comment and leaves its braces, so `{}` may sit between.
      /<View style=\{\[styles\.fill, tab !== 'timer' && styles\.hidden\]\}>\s*(?:\{\s*\})?\s*<TimerScreen onOpenHistory=/.test(appCode));
    check('no engine flag chooses a Timer', /useV2Engine|TimerV2Screen/.test(appCode), false);
    check('and no such flag exists to be read', /useV2Engine|use_v2_engine/.test(code(join(SRC, 'settings', 'SettingsProvider.tsx'))), false);
    check('nor the reaction fields that tuned the dead screen',
      /reactionOffsetMs|measuredAudioLatencyMs|correctionMode|latencySamples/.test(code(join(SRC, 'settings', 'SettingsProvider.tsx'))), false);
    // The Lab keeps its recovery controls and loses the bench that armed v1.
    const lab = code(join(SRC, 'components', 'V2Lab.tsx'));
    check('the Lab no longer arms v1', /armCompare|Arm run \(M1\)/.test(lab), false);
    truthy('but still restores a stranded gate', /restoreDefaults/.test(lab) && /changeSet\(n\)/.test(lab));
    truthy('the Lab has a button for every set', /MAX_SETS \/ 4/.test(lab) && /setRows\.map/.test(lab));
    truthy('the coach can pick any set in range',
      /pickerSets\(items\.map\(\(it\) => it\.set\)\)\.map/.test(code(join(SRC, 'components', 'SetControl.tsx'))));
    const prov = code(join(SRC, 'ble', 'V2Provider.tsx'));
    truthy('a gate that cannot take the set is caught before anything is sent',
      prov.indexOf('gatesTooOld(n, heard)') > 0 &&
        prov.indexOf('gatesTooOld(n, heard)') < prov.indexOf('buildSetParam(GATE_ID_ALL, PARAM_SET_NUMBER, n, true)'));

    // The athlete page's "No drill" card states the fact and not the argument.
    const detail = code(join(SRC, 'components', 'AthleteDetail.tsx'));
    truthy('the No drill card says runs without a drill are not charted',
      /Runs without a drill are not\s+charted\./.test(detail));
    check('without arguing the point', /share nothing but the missing label/.test(detail), false);
  }
}

console.log('\n6. THE SCREEN FITS THE DEVICE IT IS ON');
{
  // Every screen was laid out for one shape — a Dynamic Island phone, upright —
  // with its insets written down as numbers. On a 13-inch iPad that opened each
  // screen with a 32pt dead band and stretched phone-proportioned content across
  // 1032pt. The insets are measured now and the wide layouts key off width, and
  // this pins both so the numbers cannot creep back.
  const layout = code(join(SRC, 'layout.ts'));
  truthy('wide is decided by width, not by device',
    /wide: width >= WIDE_MIN_WIDTH/.test(layout) && !/isPad|Platform/.test(layout));
  const threshold = Number((layout.match(/WIDE_MIN_WIDTH = (\d+)/) || [])[1]);
  truthy('and the threshold clears every phone upright (430) but not the iPad mini (744)',
    threshold > 430 && threshold <= 744);
  truthy('the tab bar keeps its phone padding and drops the dead space elsewhere',
    /Math\.min\(insets\.bottom, 24\)/.test(layout));
  // AIR UNDER THE CLOCK. At 6 the titles crowded the status bar on an iPad in both
  // orientations (its bar stays up in landscape). A navigation bar's worth.
  truthy('a title sits well clear of the status bar', /extra = 1[6-9]\): number/.test(layout));
  // THE NUMBER IS FITTED TO ITS COLUMN, never merely enlarged. A fixed 128pt
  // centred in a 900pt stage was the phone's number with more air around it.
  truthy('the readout size is derived from the column width', /Math\.floor\(columnWidth \/ 4\.1\)/.test(layout));
  truthy('with a floor and a ceiling', /Math\.max\(96, Math\.min\(184,/.test(layout));

  // NO INSET IS A NUMBER ANY MORE.
  // The two Timers read it through TimerFrame, which owns their arrangement.
  const screens = [
    'screens/DrillsScreen.tsx',
    'screens/DrillsTab.tsx', 'screens/RepeatsScreen.tsx', 'screens/RosterScreen.tsx',
    'screens/HistoryScreen.tsx', 'screens/SettingsScreen.tsx', 'screens/DebugScreen.tsx',
    'screens/VideoMarkScreen.tsx', 'screens/VideoLibraryScreen.tsx', 'components/TimerFrame.tsx',
  ];
  for (const f of screens) {
    const src = code(join(SRC, f));
    check(`${f} has no hard-coded status-bar padding`, /paddingTop: 5[0-9]/.test(src), false);
    truthy(`${f} reads the inset instead`, /topPad\(insets/.test(src));
  }
  for (const f of ['screens/TimerScreen.tsx']) {
    const src = code(join(SRC, f));
    check(`${f} has no hard-coded status-bar padding`, /paddingTop: 5[0-9]/.test(src), false);
    truthy(`${f} is arranged by TimerFrame`, /<TimerFrame strips=\{strips\} stage=\{stage\} controls=\{controls\}>/.test(src));
    check(`${f} keeps no container of its own`, /container: \{ flex: 1/.test(src), false);
    truthy(`${f} fits its readout to the column`, /readoutSize\(mainColumnWidth\(layout\)\)/.test(src));
  }
  const app = code(join(ROOT, 'App.tsx'));
  truthy('the insets are provided at the root, with the metrics native measured first',
    /<SafeAreaProvider initialMetrics=\{initialWindowMetrics\}>/.test(app));
  truthy('and the tab bar reads its bottom inset', /paddingBottom: tabBarBottomPad\(insets\)/.test(app));
  check('rather than assuming a home indicator', /paddingBottom: 24,/.test(app), false);

  // THE SPACE IS USED, NOT CENTRED IN. A wide screen's readout is fitted to its
  // column, and the full lineup takes what is left — under the number upright,
  // beside it in landscape. Centring a fixed-size number in the empty height was
  // the first attempt, and it read as exactly what it was.
  // ONE FRAME FOR BOTH TIMERS. The experimental one had been given the inset and
  // nothing else, and on a Simulator with the engine toggle on it was the Timer
  // being looked at: "the lineup that fixed Modes isn't on Timer".
  const frame = code(join(SRC, 'components', 'TimerFrame.tsx'));
  truthy('the frame caps its column upright', /styles\.containerWide\]/.test(frame));
  truthy('and uses the wider cap in landscape', /styles\.containerLand\]/.test(frame));
  check('the Timer sets no readout size of its own', /timerWide: \{ fontSize/.test(code(join(SRC, 'screens', 'TimerScreen.tsx'))), false);
  // Upright: strips, stage as tall as its number, lineup, controls — in that order.
  truthy('upright, the lineup fills the height between the readout and the controls',
    /<View style=\{\[styles\.stage, styles\.stageNatural\]\}>\{stage\}<\/View>\s*<LineupList style=\{styles\.lineupBelow\} \/>\s*\{controls\}/.test(frame));
  truthy('with the stage no taller than its number', /stageNatural: \{ flex: 0/.test(frame));
  truthy('and the lineup taking the rest', /lineupBelow: \{ flex: 1/.test(frame));
  // Landscape: the strips go in the LEFT column with the stage, not across the top —
  // a 1150pt drill row with the name at one end and its clear button at the other
  // is a gap, not a row.
  truthy('landscape puts the strips in the readout’s column',
    /<View style=\{styles\.mainCol\}>\s*\{strips\}\s*<View style=\{styles\.stage\}>\{stage\}<\/View>\s*\{controls\}\s*<\/View>\s*<LineupList style=\{styles\.sideCol\} \/>/.test(frame));
  truthy('and a phone gets the column it always had',
    /if \(!wide\) \{[\s\S]{0,200}\{strips\}[\s\S]{0,140}<ScrollView style=\{styles\.stageScroll\}[^>]*>\s*\{stage\}\s*<\/ScrollView>\s*\{controls\}/.test(frame));
  truthy('what does not fit scrolls, and what does is centred',
    /stageFill: \{ flexGrow: 1, alignItems: 'center', justifyContent: 'center' \}/.test(frame));
  const tab = code(join(SRC, 'screens', 'DrillsTab.tsx'));
  truthy('the Modes tab caps its column upright', /wide && !landscape && styles\.rootWide/.test(tab));
  truthy('and uses the wider cap in landscape', /wide && landscape && styles\.rootLand/.test(tab));
  const drills = code(join(SRC, 'screens', 'DrillsScreen.tsx'));
  truthy('the drill readout is fitted to the column', /readoutSize\(mainColumnWidth\(layout\)\)/.test(drills));
  truthy('and the lineup follows the controls, riding the scroll',
    /<LineupList scroll=\{false\} style=\{landscape \? styles\.sideCol : styles\.lineupBelow\} \/>/.test(drills));
  check('with no flexGrow trick on the scroll content', /flexGrow: 1/.test(drills), false);
  truthy('the stage keeps its floor', /stage: \{[^}]*minHeight: 260/.test(drills));
  // THE LINEUP IS THE STRIP UNFOLDED: the same two calls, the same action.
  const lineup = code(join(SRC, 'components', 'LineupList.tsx'));
  truthy('the lineup reads the queue the strip reads',
    /roster\.currentAthlete/.test(lineup) && /roster\.upNext\(roster\.queue\.athleteIds\.length\)/.test(lineup));
  truthy('and a tap does what the strip’s picker does', /onPress=\{\(\) => roster\.jumpTo\(a\.id\)\}/.test(lineup));
  check('and it computes nothing of its own', /saveRun|completeRun|advance|setCursor/.test(lineup), false);
  truthy('Settings is a centred column on wide screens',
    /wide && styles\.bodyWide/.test(code(join(SRC, 'screens', 'SettingsScreen.tsx'))));
  const mark = code(join(SRC, 'screens', 'VideoMarkScreen.tsx'));
  truthy('the marking controls are capped below the strip', /wide && styles\.controlsInnerWide/.test(mark));
  check('but the strip itself is not — width is scrub precision',
    /styles\.strip,[^\]]*Wide/.test(mark), false);
  truthy('the video library wraps into columns on wide screens',
    /columns > 1 && styles\.cardsGrid/.test(code(join(SRC, 'screens', 'VideoLibraryScreen.tsx'))));

  // THE ATHLETE PAGE FILLS AN IPAD. A page sheet there is a centred card with the
  // roster showing through around it. Master-detail is 1.1.
  const detail = code(join(SRC, 'components', 'AthleteDetail.tsx'));
  truthy('the athlete page is full screen on wide screens and a page sheet on a phone',
    /presentationStyle=\{wide \? 'fullScreen' : 'pageSheet'\}/.test(detail));
  // Full screen starts at the top edge; a page sheet does not. The name overlapped
  // the clock until the header cleared it itself.
  truthy('and its header clears the status bar when full screen',
    /styles\.header, wide && \{ paddingTop: topPad\(insets\) \}/.test(detail));
  // A "No drill" card matches a chart's height only when there is a chart to match.
  truthy('the No drill card is text-sized when it has no chart beside it',
    /<UnlabeledCard count=\{unlabeled\.length\} matchChart=\{series\.length > 0\} \/>/.test(detail));
  truthy('and only then takes a chart’s height', /matchChart && styles\.unlabeledMatch/.test(detail));
  check('never unconditionally', /unlabeledCard: \{[^}]*minHeight/.test(detail), false);
  // AND ITS PAGER SURVIVES A ROTATION. pageW re-measures; the offset did not.
  truthy('the chart pager puts its offset back when its width changes',
    /useEffect\(\(\) => \{\s*if \(pageW > 0\) ref\.current\?\.scrollTo\(\{ x: pageRef\.current \* pageW, animated: false \}\);\s*\}, \[pageW\]\);/.test(detail));

  // THE ORPHAN COUNT IS A BADGE, NOT A SENTENCE. The words live on as the button's
  // accessibility label, which is what the earlier "says in words" guard now reads.
  const roster = code(join(SRC, 'screens', 'RosterScreen.tsx'));
  check('the roster no longer prints an orphan sentence', /styles\.orphanNote/.test(roster), false);
  truthy('the History button carries the count for a screen reader',
    /accessibilityLabel=\{\s*orphans > 0\s*\?/.test(roster));
}

console.log('\n7. A GATE SHOWS ONLY WHAT IT HAS, AND THE SENSORS RUN AT 250 Hz WHEN TIMING');
{
  // v3 boards (g2 firmware) report battery, buzzer and start signal in a new caps2
  // byte. Twenty v2 boards in the field get the same firmware and an app on older
  // firmware gets nothing — and both must look exactly as they did: no "--%", no
  // greyed toggles, no extra line. Every claim reads code(), not prose.
  const setc = code(join(SRC, 'components', 'SetControl.tsx'));
  truthy('the battery line lists only gates that report battery sense',
    /\(h\.caps2 & CAP2_BATTERY\) !== 0 && h\.batteryPct != null/.test(setc));
  truthy('and without one the bar is just the dot', /\) : batteries\.length \? \(/.test(setc));
  check('no placeholder percentage is ever drawn', /--%|'—%'|\?\?\s*'--'/.test(setc), false);

  const settingsC = code(join(SRC, 'screens', 'SettingsScreen.tsx'));
  // One Gates section: the distance sliders for any ready session, the buzzer
  // controls only for a gate that has a buzzer.
  truthy('the buzzer controls exist only when a gate has a buzzer',
    /\{hasBuzzer \? \(\s*<View style=\{roleGates\.length \? styles\.gatesGap : undefined\}>/.test(settingsC));
  truthy('hasBuzzer is read from caps2', /const hasBuzzer = v2\.connected && hwList\.some\(\(h\) => \(h\.caps2 & CAP2_BUZZER\) !== 0\)/.test(settingsC));
  check('no start switch in Settings: the choice is on the Timer', /Start signal|StartSignal/.test(settingsC), false);

  const timerC = code(join(SRC, 'screens', 'TimerScreen.tsx'));
  truthy('the Timer uses the GO beep only when the start gate reports it',
    /startMode === 'mode2' && canBeep\(1\) \? 'mode2' : startMode === 'quick' && canQuick \? 'quick' : null;/.test(timerC) && /const canQuick = canBeep\(1\) && startFw >= FW_START_BEEPS;/.test(timerC) && /caps2 \?\? 0\) & CAP2_START_SIGNAL\) !== 0/.test(timerC));
  {
    const sc = code(join(SRC, 'components', 'StartChoice.tsx'));
    truthy('the Timer shows the choice', /<StartChoice\s/.test(timerC));
    for (const [l, m] of [['Mode 1', 'mode1'], ['Mode 2', 'mode2'], ['Quick start', 'quick']]) truthy(`${l} is a button`, new RegExp(`label="${l}"[^\\n]*onPress=\\{\\(\\) => setStartMode\\('${m}'\\)\\}`).test(sc));
    truthy('Quick start is dimmed on an older gate, with the reason on screen', /label="Quick start"[^\n]*disabled=\{locked \|\| !!quickReason\}/.test(sc) && /const why = reason \?\? quickReason;/.test(sc) && /newer software/.test(timerC));
    truthy('its wait is Fixed or Random in the sheet, and remembered', /quick: \[\{ key: 'quick', label: 'Wait before GO' \}\]/.test(sc) && /quick: d\.quick/.test(code(join(SRC, 'settings', 'SettingsProvider.tsx'))));
    truthy('Mode 2 is dimmed, with the reason on screen', /label="Mode 2"[^\n]*disabled=\{locked \|\| !!reason\}/.test(sc) && /\{why \? <Text/.test(sc));
    truthy('the waits open from it', /onPress=\{\(\) => setOpen\(true\)\}[\s\S]{0,300}'Quick start settings' : 'Mode 2 settings'[\s\S]{0,200}Settings</.test(sc) && /<SheetHost visible=\{open\}[\s\S]{0,160}<WaitSheet/.test(sc));
    truthy('the wait before the first beep is a slider on the Timer, and is saved', /<WaitSlider[\s\S]{0,300}onCommit=\{\(ms\) => setStartDelays\(\{ \.\.\.startDelays, \[first\]: \{ min: ms, max: ms \} \}\)\}/.test(sc));
    const sp = code(join(SRC, 'settings', 'SettingsProvider.tsx'));
    truthy('under a key of its own, read back at launch', /setSetting\('marks_wait_ms', String\(d\.marks\.min\)\)/.test(sp) && /getSetting\('marks_wait_ms'\)/.test(sp));
    truthy('the slider can be dragged, and worked with VoiceOver', /onPanResponderRelease/.test(code(join(SRC, 'components', 'WaitSlider.tsx'))) && /onAccessibilityAction/.test(code(join(SRC, 'components', 'WaitSlider.tsx'))));
    truthy('the distance is behind Advanced, which opens', /onPress=\{\(\) => setAdvanced\(\(a\) => !a\)\}/.test(sc) && /\{advanced \? \([\s\S]{0,500}setSoundDistanceM/.test(sc));
    truthy('the sheet has the other two waits, the distance and a reset', /WAITS\[style\]\.map\(\(\{ key, label \}\)/.test(sc) && /setSoundDistanceM\(soundDistanceM [+-] 0\.5\)/.test(sc) && /\[key, DEFAULT_DELAYS\[key\]\]/.test(sc));
    truthy('its buttons are 48pt', /step: \{ minWidth: 48, minHeight: 48/.test(sc) && /seg: \{ minHeight: 48/.test(sc));
    truthy('Cancel shows from the tap to the finish', /const armed = [^;]*sigWaiting \|\| sigPending;/.test(timerC) && /!armed && !isRunning[\s\S]{0,900}label="Cancel" onPress=\{doCancel\}/.test(timerC) && /sigPending\) v2\.cancelSignal\(\)/.test(timerC));
    truthy('a start gate that stays silent is reported', /did not beep/.test(timerC) && /v2\.signalFailedAt/.test(timerC));
  }

  // ARM: from the moment a rep is STARTED until it ends, for every engine. An open
  // timing screen with nothing started is not armed. A pre-g2 app never sends it,
  // and g2 gates keep 250 Hz for such an app (firmware: appArmSeen).
  const appC = code(join(ROOT, 'App.tsx'));
  check('no screen-visibility arming is left in App.tsx', /setTimingVisible|timingVisible/.test(appC), false);
  const prov = code(join(SRC, 'ble', 'V2Provider.tsx'));
  for (const st of ['armPending', "engineState !== 'idle'", "drillState !== 'idle'", "repeatState !== 'idle'",
    "restState !== 'idle'", "signalState !== 'idle'"]) {
    truthy(`the session counts as armed while ${st}`, prov.includes(`const sessionActive =`) &&
      prov.slice(prov.indexOf('const sessionActive ='), prov.indexOf('const sessionActive =') + 300).includes(st));
  }
  truthy('ARM follows the session, and the first message on a ready session announces the app',
    /if \(armSentRef\.current !== sessionActive\) send\(sessionActive\);/.test(prov));
  truthy('and refreshes inside the gate’s 90 s expiry', /setInterval\(\(\) => send\(true\), 30000\)/.test(prov));
  // A REP NEVER STARTS ON A SLOW SENSOR. The waiting itself is run in verify-sensors.mjs.
  for (const [name, gated] of [['arm', 'armGated'], ['armDrill', 'armDrillGated'], ['armRepeat', 'armRepeatGated']]) {
    truthy(`${name} waits for the sensors`, new RegExp(`${name}: ${gated},`).test(prov));
  }
  truthy('so does the GO beep start', /const startSignal = useCallback\([\s\S]{0,300}afterSensorsReady\(\(\) => \{/.test(prov));
  truthy('but a rest rep starts at once: its start is the tap itself', /armRestRep: armRestRepNow,/.test(prov) &&
    !/afterSensorsReady\(\(\) => armRestRep/.test(prov));
  // Start-signal runs are ordinary Timer runs with a buzzer-start tag.
  const timerSave = code(join(SRC, 'screens', 'TimerScreen.tsx'));
  truthy('a start-signal run is saved as mode 1, through the same save as any other',
    /mode: 1,/.test(timerSave) && (timerSave.match(/saveRun\(\{/g) || []).length === 1);
  truthy('marked buzzer start', /startSource: 'buzzer'/.test(timerSave));
  truthy('and History shows the tag', /const goStart = goTag\(item\.raw_json\);/.test(code(join(SRC, 'screens', 'HistoryScreen.tsx'))));

  // Firmware invariants, read from gate-g2.ino.
  const fwPath = join(ROOT, 'firmware', 'gate-g2', 'gate-g2.ino');
  const fw = code(fwPath);
  check('the TF-Luna save-settings command is never sent', /0x5A,\s*0x04,\s*0x11/i.test(fw), false);
  truthy('boot sets 250 Hz with the bytes Louis gave', /LUNA_RATE_250\[6\] = \{ 0x5A, 0x06, 0x03, 0xFA, 0x00, 0x5D \}/.test(fw));
  truthy('power saving on is 10 Hz', /LUNA_PS_ON_10\[6\] = \{ 0x5A, 0x06, 0x35, 0x0A, 0x00, 0x9F \}/.test(fw));
  truthy('power saving off', /LUNA_PS_OFF\[6\]   = \{ 0x5A, 0x06, 0x35, 0x00, 0x00, 0x95 \}/.test(fw));
  truthy('leaving power saving re-asserts 250 Hz', /done == LP_PS_OFF\) \{ lunaSend\(LUNA_RATE_250, LP_RATE\); \}/.test(fw));
  truthy('an app that never sent ARM keeps the sensor at full rate', /if \(bleConnected && !appArmSeen\) return false;/.test(fw));
  truthy('so does a partner that never reports (older firmware)',
    /if \(!peerInfoMs\[i\] \|\| ageMs\(nowMs, peerInfoMs\[i\]\) >= PEER_INFO_FRESH_MS\) return false;/.test(fw));
  truthy('and anything timing anywhere in the set', /if \(timingActive\(nowMs\)\) return false;/.test(fw));
  truthy('rev 3 never drives GPIO25', /if \(hwRev >= 3\) \{[\s\S]{0,400}\} else \{\s*pinMode\(BUZZER_PIN, OUTPUT\);/.test(fw));
  check('GPIO34 is read only through the rev-3 battery path', [(fw.match(/BATT_PIN_V3/g) || []).length,
    /void battService\([^)]*\) \{\s*if \(hwRev < 3\) return;/.test(fw),
    (fw.match(/= battPinMv\(\)/g) || []).length,
    /bool testBatt\(\) \{\s*if \(!needRev3\(\)\) return false;/.test(fw),
    /void battCalibrate\(int mv\) \{\s*if \(!needRev3\(\)\) return;/.test(fw)], [4, true, 2, true, true]);
  truthy('the radio never sleeps (contract §15)', (fw.match(/WiFi\.setSleep\(false\)/g) || []).length === 2);
  truthy('the a3 params blob is untouched', /static_assert\(sizeof\(Params\) == 16/.test(fw));
  truthy('80 MHz stays off unless chosen', /#define EQ_CPU_80MHZ 0/.test(fw));
  truthy('a wake is reported until 250 Hz is confirmed', /if \(updBusy\(\) \|\| \(!lunaLow && !lunaAtFull\(\)\)\) f = \(f & ~GI_LUNA_LOW\) \| GI_LUNA_WAKING;/.test(fw));
  // The display wakes on activity at once, and never dims or blanks while armed.
  truthy('activity wakes the OLED immediately', /void markActivity\(\) \{ lastActivityMs = millis\(\); oledWakeNow\(\); \}/.test(fw));
  truthy('a beam edge is activity', /V2_BEAM_CLEAR, sharedMicros\(\), 0\);\s*markActivity\(\);/.test(fw));
  truthy('a result is a state change, and every state change is activity',
    /void saGo\(SaState s\) \{[\s\S]{0,120}markActivity\(\);/.test(fw));
  truthy('ARM is activity', /appArmRefreshMs = millis\(\);[\s\S]{0,120}markActivity\(\);/.test(fw));
  truthy('the OLED never dims or blanks while timing', /if \(timingActive\(nowMs\) \|\| updBusy\(\)\) lastActivityMs = nowMs;/.test(fw));
  truthy('auto-off never fires while timing',
    /void autoOffService[\s\S]{0,260}if \(bleConnected \|\| timingActive\(nowMs\) \|\| updBusy\(\)\) \{ lastActivityMs = nowMs; return; \}/.test(fw.replace(/\/\/.*$/gm, ''))
    && /bool timingActive[\s\S]{0,120}if \(saIsActive\(\) \|\| ssPending\) return true;/.test(fw));
  // Without this exact plain-C function the esp32 core accepts a new version the moment it starts.
  const up = readFileSync('firmware/gate-g2/gate_update.h', 'utf8');
  truthy('a new version is on trial, not accepted at once', /extern "C" bool verifyRollbackLater\(\) \{ return updHook\(\); \}/.test(up));
  truthy('a signature is checked before anything is written', up.indexOf('!updSigned(d') > 0 && up.indexOf('!updSigned(d') < up.indexOf('esp_ota_begin('));
  truthy('auto-off defaults to never', /ExtParams xp = \{ 1, 60, 300, 0 \};/.test(fw));
  // Partitions: Minimal SPIFFS from the sketch folder, NVS where it always was.
  const parts = read(join(ROOT, 'firmware', 'gate-g2', 'partitions.csv'));
  truthy('the sketch carries the Minimal SPIFFS table', /app0,\s*app,\s*ota_0,\s*0x10000,\s*0x1E0000/.test(parts));
  truthy('with NVS at the default table’s offset and size, so HWREV and settings survive',
    /nvs,\s*data,\s*nvs,\s*0x9000,\s*0x5000/.test(parts));
  truthy('and a build on the wrong menu stops', /#ifndef ARDUINO_PARTITION_min_spiffs\s*#error/.test(fw));
}

console.log('\n8. EACH GATE\u2019S DETECTION DISTANCE IS SETTABLE, AND SAVED ON THE GATE');
{
  // The cutoff has been a per-gate param since f2 (SET_PARAM 0x0003, persisted),
  // so this ships in an app update with no firmware change, a3 gates included.
  const settingsC = code(join(SRC, 'screens', 'SettingsScreen.tsx'));
  truthy('the Gates section appears for any ready session with roles',
    /const roleGates = v2\.ready \? v2\.gates\.filter\(\(g\) => g\.id != null && g\.role != null\) : \[\];/.test(settingsC));
  truthy('with one slider per gate, named by role',
    /roleGates\.map\(\(g\) => \(\s*<DistanceSlider/.test(settingsC) && /'Start gate' : 'Finish gate'/.test(settingsC));
  const distPart = settingsC.slice(settingsC.indexOf('{roleGates.length ? ('), settingsC.indexOf('{hasBuzzer ? ('));
  truthy('the distance part was found', distPart.length > 200);
  check('and no firmware capability gates it', /caps2|CAP2_|hasBuzzer/.test(distPart), false);
  truthy('locked while anything is timing', /disabled=\{timingNow \|\|/.test(settingsC));
  const sl = code(join(SRC, 'components', 'DistanceSlider.tsx'));
  truthy('range 0.3 to 4 m, default 1 m',
    /DISTANCE_MIN_CM = 30;/.test(sl) && /DISTANCE_MAX_CM = 400;/.test(sl) && /DISTANCE_DEFAULT_CM = 100;/.test(sl));
  truthy('the far stretch is marked from 2.5 m', /DISTANCE_CAUTION_CM = 250;/.test(sl) && /styles\.caution/.test(sl));
  truthy('with Louis\u2019s wording', /Less reliable past 2\.5 m, especially with dark clothing or bright sun\./.test(sl));
  check('and nothing calls the rest reliable', /[^s]reliable(?! past)/i.test(sl.replace(/Less reliable past/g, '')), false);
  truthy('it commits on release, not on every move', /onPanResponderRelease[\s\S]{0,160}onCommit\(cm\)/.test(sl));
  const prov = code(join(SRC, 'ble', 'V2Provider.tsx'));
  truthy('the value is saved on the gate', /buildSetParam\(gateId, PARAM_THRESHOLD_CM, want, true\)/.test(prov));
  truthy('and confirmed only by a status that arrived after the write',
    /st != null && st\.receivedAt > writeAt \? st : undefined/.test(prov));
}

console.log('\n9. THE LIVE DISTANCE PREVIEW NEVER RUNS WHILE TIMING; THE BLOCKED WARNING NEVER STOPS ONE');
{
  const fw = code(join(ROOT, 'firmware', 'gate-g2', 'gate-g2.ino'));
  const a3 = code(join(ROOT, 'firmware', 'gate-g1', 'gate-g1.ino'));
  const rule = /bool beam = \(dist > 0 && dist <= \(int\)params\.thresholdCm\);/;
  truthy('detection is the a3 rule, unchanged', rule.test(fw) && rule.test(a3));
  truthy('the preview judges a reading by that same rule',
    /bool would = \(lunaLastDist > 0 && lunaLastDist <= params\.thresholdCm\);/.test(fw));
  truthy('the gate refuses a preview while anything is timing', /if \(f\[2\] && !timingActive\(millis\(\)\)\) previewUntilMs/.test(fw));
  truthy('and ends one the moment timing starts', /if \(timingActive\(nowMs\) \|\| \(long\)\(nowMs - previewUntilMs\) >= 0\) \{ previewUntilMs = 0; return; \}/.test(fw));
  truthy('a preview the app stops refreshing dies on the gate', /PREVIEW_TTL_MS = 5000;/.test(fw));
  truthy('at most 10 readings a second', /PREVIEW_PERIOD_MS = 100;/.test(fw));
  truthy('blocked is read from the detection state, so it works at 10 Hz',
    /gateBlocked = v2LastBeam && beamBrokenSinceMs && ageMs\(nowMs, beamBrokenSinceMs\) >= BLOCKED_HOLD_MS;/.test(fw));
  check('and the blocked flag touches no run', /gateBlocked[^;\n]*sa(Go|OnEvent)|if \(gateBlocked\)[^\n]*(saGo|return)/.test(fw), false);

  const prov = code(join(SRC, 'ble', 'V2Provider.tsx'));
  truthy('the app runs the preview only while nothing is timing',
    /const previewOn = previewWanted && connected && phase === 'ready' && !sessionActive;/.test(prov));
  truthy('and refreshes it inside the gate\u2019s timeout', /const t = setInterval\(send, 2000\);/.test(prov));
  const settingsC = code(join(SRC, 'screens', 'SettingsScreen.tsx'));
  truthy('Settings wants it only in the foreground, and drops it when closed',
    /setPreviewWanted\(foreground && anyPreview\);\s*return \(\) => setPreviewWanted\(false\);/.test(settingsC));
  truthy('a gate without the capability shows no live line',
    /if \(\(\(v2\.hw\[id\]\?\.caps2 \?\? 0\) & CAP2_RANGE_PREVIEW\) === 0\) return undefined;/.test(settingsC));
  const sl = code(join(SRC, 'components', 'DistanceSlider.tsx'));
  truthy('0 means nothing in range, never 0 m', /reading\.distCm === 0/.test(sl) && /'Nothing in range\.'/.test(sl));
  truthy('strength 65535 says too much sunlight', /reading\.amp === 65535/.test(sl) && /'Too much sunlight for the sensor right now\.'/.test(sl));
  truthy('the live reading says what it means', /Nearest object is \$\{/.test(sl) && /It would trigger\./.test(sl) && /It won’t trigger\./.test(sl));
  truthy('something held inside the cutoff for 2 s is called out', /2000 - \(Date\.now\(\) - insideSince\.current\)/.test(sl));
  const setc = code(join(SRC, 'components', 'SetControl.tsx'));
  truthy('the blocked warning is worded for both causes', /Something is in front of the \{r\} gate/.test(setc));
  check('and stops nothing', /blocked[\s\S]{0,80}(resetEngine|cancelDrill|cancel)/.test(setc), false);
}

console.log('\n=============================');
console.log(
  failures === 0
    ? 'RESULT: OK — every feature has a way in, and it is where you would look.'
    : `RESULT: ${failures} FAILURE(S)`,
);
process.exit(failures === 0 ? 0 : 1);
