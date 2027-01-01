# More than three sets

Set numbers 1 to 8, on branch `feature/v3-more-sets`. **Simulated only. Nothing is flashed.**
Firmware: `gate-g1-a5` (field boards) and `gate-g2-b13-sets8` (v3 boards).

This branch is `fix/gate-v3-audit` (`gate-g2-b12-review`) plus `feature/more-sets`. Both of those are unchanged. On the
older branch, the build with 8 sets was called `gate-g2-b7`. **Do not flash that one:** another b7, without 8 sets, exists too.

## Risks
1. **Never tried on real gates.** Two sets at once is the most ever run. How 16 real gates share the air with Bluetooth, and how
   16 sensors affect each other's light, is not simulated.
2. **Runs that need repeating.** In the simulator no run was ever given a wrong time or another set's time. But with 8 sets
   all crossing at exactly the same instant, and gates half unaware of each other, 16% of app runs had no time. With crossings
   spread over 0.1 s it was 0.4%.
3. **Button runs feel it more.** After button 1 the gate waits on STARTING until it has heard from its partner. In bad
   radio conditions that takes over 1.5 s in many runs. The coach must wait for ACTIVATED.
4. **A mix of old and new firmware.** Set 4 or above needs b13 or a5 on **both** gates of the pair, and the app from this
   branch. The app refuses to send it if it hears an older gate, because that gate would turn it into Set 3. It can only
   check gates it can hear, so keep both gates of the pair on.
5. **Going back.** Flash b12 onto a gate on Set 4 or above and it comes up as Set 3. Put it on Set 1 to 3 first.
6. **Holding button 1 at switch-on puts a gate back on Set 1,** possibly on top of another pair.
7. **a5 is older than b12 inside.** A gate that restarts in the middle of a button run can still give a nonsense time on a5.
   b12 and b13 have that fixed.

## How it works
| Set | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 |
|---|---|---|---|---|---|---|---|---|
| Wi-Fi channel | 1 | 6 | 11 | 1 | 6 | 11 | 1 | 6 |

Only three Wi-Fi channels do not overlap, so Set 4 and up share one. Gates already sort messages by the
sender's set number (`SETS-G1.md` 5b), so sharing a channel is safe. That rule has been in every build since
`gate-g1-a2`, which is why gates on Sets 1-3 need no update.

New in a5 and b13:
- Set numbers 4-8 are accepted. A number the gate does not have is **refused**. a3 and a4 turn "Set 4" into
  Set 3, on top of a working pair.
- The heartbeat has one more byte: the highest set the gate accepts. The app reads it and will not send Set 4
  or above unless every gate it hears can take it.

Nothing else in timing, clock sync or detection changed.

## What needs updating
| | Update? |
|---|---|
| Gates on Sets 1-3 with `gate-g1-a2`, a3, a4 or `gate-g2-b1` to b12 | **No** |
| Both gates of every pair on Set 4 or above | **Yes:** `gate-g1-a5`, or `gate-g2-b13` on a v3 board |
| The phone that sets the number, and any phone using Set 4 or above | **Yes:** app from `feature/v3-more-sets` |
| Phones that only use Sets 1-3 | No |
| Any gate still on `gate-f2-FROZEN` | Do not use it near Sets 1, 4 or 7. It cannot tell sets apart |

An older app lists Set 4 and up under "Gates with no readable set".

**Going back:** a gate on Set 4 or above that is flashed with older firmware comes up as Set 3. Hold B1
while switching it on to return it to Set 1.

## What limits it
1. **Real tests.** Two sets together is the most ever run on real gates.
2. **One radio per gate** for Bluetooth and Wi-Fi. How it copes with 16 gates nearby is not simulated.
3. **Crossings at the same instant on a shared channel.** Two messages can collide and are not repeated
   beyond the second copy. See the last line of the table.
4. **The status message** holds only 0-7. The app takes the full number from the heartbeat (up to 255).
5. One phone per set, and lane spacing.

## Simulator results
`node scripts/sim-sets.mjs <a3 sketch> firmware/gate-g1/gate-g1.ino`: the real firmware, a3 on Sets 1-3 and a5 above,
5 runs of 260 s. Reps with no time:

| Conditions | 1 set | 4 sets | 6 sets | 8 sets |
|---|---|---|---|---|
| Every gate hears every channel | 0 of 225 | 0 of 896 | 0 of 1349 | 0 of 1797 |
| + 10% of packets lost | 0% | 1.2% | 0.9% | 0.7% |
| + 30% of packets lost | 12.9% | 9.5% | 9.3% | 8.5% |
| + deaf 10% of the time, in short blackouts | 10.2% | 6.6% | 7.2% | 8.3% |
| + all sets cross within 0.1 s, gates half unaware of each other | 0% | 0.2% | 0% | 0.4% |
| + all sets cross at the same instant, likewise | 0% | 2.4% | 6.2% | 11.2% |

- **No wrong times and no crossings from another set** in any of these, or with a4, a5, b6 and b7 mixes, or 12 sets.
- The busiest channel was in use at most 1.3% of the time.
- Timing error does not grow with more sets: at most 6 ms on a4, a5 and g2; up to 45 ms on a3, which is a3's own fault.
- Timing error on the v3 build is the same with 8 sets as with 1: 5 to 6 ms at worst.
- Control: four sets all on a3, where Set 4 becomes Set 3, gave 58 wrong times in 395 reps. The simulator does catch a clash.

### 16 gates on b13
`node scripts/sim-sets.mjs --sets 8 firmware/gate-g2/gate-g2.ino`, and again with `--buttons`. Runs with no time:

| Conditions | App runs | Button 1 runs |
|---|---|---|
| Every gate hears every channel | 1 of 1063 | 0 of 1074 |
| + 10% of packets lost | 1.2% | 2.7% |
| + 30% of packets lost | 10.1% | 29.4% |
| + deaf 10% of the time, in short blackouts | 6.8% | 23.7% |
| + all sets cross within 0.1 s, gates half unaware of each other | 0.4% | 3.0% |
| + all sets cross at the same instant, likewise | 15.5% | 52.8% |

- No wrong time and no crossing from another set in about 39,000 runs. That includes a3, b12 and b13 on Sets 1-3 with b13 or a5 above.
- With nothing lost, every button run had the right beeps on both gates, and each gate showed its own partner's battery. The one
  gate with a low battery was the only one to give the warning. With packets lost, a beep or a battery reading is sometimes
  missing, but none came from another set.
- Most of the missed button runs were still on STARTING 1.5 s after the press, when the simulated athlete ran anyway.
- Every set presses and crosses at the same instant in the last line. That is far harsher than a practice.
- Control: four sets all on b12, where Set 4 becomes Set 3, gave 52 wrong times in 402 reps. The simulator catches a clash.

**Not simulated:** Bluetooth, the chip sharing its radio, sensors seeing each other's light, real range, people in the way.

## Bench test: 4 gates, 2 of them flashed
Pair X stays on a3 on Set 1. Pair Y gets a5 (b13 on v3 boards). Two phones. The first one has the app from
`feature/v3-more-sets`; the second can keep its old app.

1. **X off, Y on.** Phone 1: connect, Settings > Developer mode > Diagnostics & v2 Lab > **Set 4**. The log says
   `Set 4 persisted on 2 gate(s)`. Switch both Y gates off and on. **Pass:** the display shows `S4 2g`.
2. **Y off, X on.** Phone 1: connect to X and tap **Set 4**. **Pass:** the log says `Set 4 NOT sent`, and X still
   shows `S1 2g` after switching off and on.
3. **All four on, within arm's reach.** Wait 2 minutes. **Pass:** `S1 2g` and `S4 2g` throughout, never `!`.
4. **20 overlapping reps on each set.** Phone 1 on Set 4, phone 2 on Set 1. Break Y's beams during X's runs, and
   the other way round. **Pass:** 40 of 40 saved, and neither phone reacts to the other set.
5. **Same again at real gate distance,** 10 reps each, sets side by side. **Pass:** 20 of 20.

Sets 1 and 4 share a channel, so this covers what is new. It does not prove four sets at once: that takes
8 gates, steps 3 to 5 with all four sets running. Do that before promising it to anyone.

## Setting the numbers
Set one pair at a time with the others **switched off**. New gates are all on Set 1, and a set-number command
reaches every gate on the same set. Switch both gates off and on afterwards.

## Adding more later
Raise `SET_MAX` in both sketches and `MAX_SETS` in `src/ble/sets.ts`; `verify-timing` fails if they differ. Never move
or renumber a set that has shipped. Gates on existing sets need no update. `SET_MAX=12 node scripts/sim-sets.mjs --sets 12 ...`
tries it first.
