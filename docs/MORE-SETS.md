# More than three sets

Set numbers 1 to 8, on branch `feature/more-sets`. **Simulated only. Nothing is flashed or merged.**
Firmware: `gate-g1-a5` (field boards) and `gate-g2-b7` (v3 boards).

## How it works
| Set | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 |
|---|---|---|---|---|---|---|---|---|
| Wi-Fi channel | 1 | 6 | 11 | 1 | 6 | 11 | 1 | 6 |

Only three Wi-Fi channels do not overlap, so Set 4 and up share one. Gates already sort messages by the
sender's set number (`SETS-G1.md` 5b), so sharing a channel is safe. That rule has been in every build since
`gate-g1-a2`, which is why gates on Sets 1-3 need no update.

New in a5 and b7:
- Set numbers 4-8 are accepted. A number the gate does not have is **refused**. a3 and a4 turn "Set 4" into
  Set 3, on top of a working pair.
- The heartbeat has one more byte: the highest set the gate accepts. The app reads it and will not send Set 4
  or above unless every gate it hears can take it.

Nothing else in timing, clock sync or detection changed.

## What needs updating
| | Update? |
|---|---|
| Gates on Sets 1-3 with `gate-g1-a2`, a3, a4 or `gate-g2-b1` to b6 | **No** |
| Both gates of every pair on Set 4 or above | **Yes:** `gate-g1-a5`, or `gate-g2-b7` on a v3 board |
| The phone that sets the number, and any phone using Set 4 or above | **Yes:** app from `feature/more-sets` |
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
- Control: four sets all on a3, where Set 4 becomes Set 3, gave 58 wrong times in 395 reps. The simulator does catch a clash.

**Not simulated:** Bluetooth, the chip sharing its radio, sensors seeing each other's light, real range, people in the way.

## Bench test: 4 gates, 2 of them flashed
Pair X stays on a3 on Set 1. Pair Y gets a5 (b7 on v3 boards). Two phones. The first one has the app from
`feature/more-sets`; the second can keep its old app.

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
