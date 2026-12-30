# Bug audit: detect-distance and gate-v3

Checked: timing accuracy, start/finish sync, reconnects, low-power wake-up, saved settings, old app
with new gate, new app with old gate.

**How to read the evidence.** Nothing here has run on a real gate yet.
- *Simulated*: the real `.ino` file was compiled on the PC and run against fake hardware (two gates
  with their own clocks, a sensor, radio, storage and Bluetooth). `TIMING-CHECK.md` says which
  figures behind it are proven and which are assumed.
- *App test*: the app's own code was run against fake gates.
- *Read*: found by reading the code, not reproduced.

Run them with `node scripts/verify-firmware.mjs`, `node scripts/verify-session.mjs` and
`node scripts/verify-timing.mjs`. The first needs a C++ compiler (`pip install ziglang`).

Fixes are on two branches: `fix/detect-distance-audit` (app) and `fix/gate-v3-audit` (the same app
fixes, plus firmware). The firmware bugs marked a3 are **still in your field units.** They are fixed in
`gate-g1-a4` (branch `fix/gate-g1-a4`), which is not on any gate yet.

## Gate firmware

| # | Bug | In a3? | In g2-b1? | Now (g1-a4 and g2-b4) |
|---|---|---|---|---|
| F1 | Crossings stamped late while the display redraws | Yes, simulated | Yes | Fixed |
| F2 | The two gate clocks drift apart by up to 13 ms | Yes, simulated | Yes | Fixed |
| F3 | A restarted gate leaves its partner on the old clock | Yes, simulated | Yes | Fixed |
| F4 | A gate armed with B1 disarms itself | Yes, simulated, rare | Yes, often | Fixed |
| F5 | Phone commands sent close together are lost | Yes, simulated | Yes | Fixed |
| F6 | "Start timing" forgotten as it arrives | No | Yes | Fixed |
| F7 | False "something is in front of the gate"; display blanks on a crossing | No | Yes | Fixed |
| F8 | Auto-off sleeps too early | No | Yes | Fixed |
| F9 | Waking a gate with B1 wipes its settings | No | Yes | Fixed |
| F10 | Sensor left at 10 readings a second during a rep | No | Yes | Fixed |
| F11 | Sensor stuck at 100 readings a second after a power dip | Yes, simulated | Yes | Fixed |
| F12 | Switching on a third gate on the same set throws the clock out | Yes, simulated | Yes | Fixed |

### F1. Crossings stamped late while the display redraws
Drawing the running clock blocks the gate for at least 27 ms, ten times a second. A crossing in that
gap is stamped when the drawing ends.

Simulated Timer splits more than 5 ms out (`TIMING-CHECK.md` has every setup and the ranges):

| Display on | a3 | a4 |
|---|---|---|
| Finish gate, or both | 23–37% | under 1% |
| Start gate only | under 1%, or about 6% if the start gate keeps time | 0% |
| Neither | under 1% | 0% |

With a display only on the start gate, the error comes from F2, not from a late stamp.

- **Affects:** the Timer, and runs started with B1. Modes drills do not turn on the gate's running
  clock, so they should not be affected.
- **Reproduce:** `BALL-DROP.md`.
- **Test:** `gate-times`.

### F2. The two gate clocks drift apart by up to 13 ms
Every 10 s a gate threw away its best clock reading and accepted the next one, however delayed. If
the partner was redrawing at that moment, the clock was wrong for a second or more.
- **Reproduce:** hard to see alone. It shows with a display only on a start gate that keeps time.
- **Test:** `clock-1` to `clock-7`. On a3 the worst was 13 ms; on a4 and b4 it is under 0.6 ms.

### F3. A restarted gate leaves its partner on the old clock
Swap the battery in the gate that keeps time, and the other gate calls itself synced for up to 4 s
in the simulation (up to 10 s by design) while using the old clock.
- **Reproduce:** switch the lower-MAC gate off and on during a session and time a run within 5 s of
  it returning. The split is wildly wrong or withheld.
- **Test:** `master-reboot-1` to `-4`.

### F4. A gate armed with B1 disarms itself
A partner's message landing between two clock reads looked 49 days old, so the partner seemed gone.
- **Reproduce:** arm with B1 and leave it. b1 dropped out within a minute. a3 did it once in 40 waits
  of 25 s, so expect to wait.
- **Tests:** `armed-busy`, `standalone`. With a busy partner a3 dropped out 4 times in 2 minutes.

### F5. Phone commands sent close together are lost
The gate held one waiting command, and a second one overwrote it.
- **Reproduce:** hard to do by hand. The visible result is a gate display that does not follow the app.
- **Test:** `cmd-burst`.

### F6–F8. The same clock-read mistake as F4, elsewhere in b1
- F6: 3 of 1,500 "start timing" messages forgotten.
- F7: 6 false blocked warnings and 18 blanked displays in 150 crossings.
- F8: with auto-off at 1 minute, gates slept after 20–115 s of normal use. Auto-off is "never" by default.
- **Reproduce:** b1 with `AUTO_OFF_MIN` at 1, breaking the beam twice a second.
- **Tests:** `arm`, `stamps`, `autooff`.

### F9. Waking a gate with B1 wipes its settings
B1 held at power-up restores factory settings, and waking with B1 counted as that.
- **Reproduce:** b1, detection distance 2.5 m, let auto-off sleep the gate, wake it with B1. It is
  back to 1.0 m and Set 1.
- **Test:** `wake-button`. Holding B1 at a normal power-up still restores defaults.

### F10–F11. Sensor left at the wrong speed
If the sensor's reply to "save power" was lost, the gate believed it was at full speed. b1 also had no
check for a sensor that restarted at its own default of 100 a second.
- **Reproduce:** F11: during a rep, unplug and replug the sensor. `LOOPSTAT` shows about 100 frames a
  second on b1 and about 250 within a few seconds on b4.
- **Tests:** `ps-echo-lost`, `luna-reset`.

### F12. Switching on a third gate on the same set throws the clock out
For its first few seconds a gate believes it keeps time, and answers clock requests with its own clock.
With a MAC address between those of the pair, a3 believed it: at 13 of 40 switch-on moments the pair's
clocks were up to 30 s apart, for up to 10 s. A run timed then is obviously wrong or not saved.
- **Reproduce:** with a pair in use on Set 1, switch on another Set 1 gate and time runs over the next
  15 s. Try several times.
- **Avoid on a3:** keep spare gates on another set number, or off.
- **Tests:** `third-gate-1` to `-4`. a4 and b4 were never out by more than 0.5 ms in 40 tries.

## App
All of these are in `feature/detect-distance` and `feature/gate-v3`, and affect a3 gates too.

| # | Bug | Reproduce | Now |
|---|---|---|---|
| A1 | "Both gates ready", but no crossing is recognised | Switch the connected gate off and on while it says "Setting up gates" | Setup restarts with the link |
| A2 | Every rep withheld as "not synced" | Connect within a second or two of powering both gates | The app keeps asking until the clocks sync |
| A3 | Still "Both gates ready" with one gate off | Switch the finish gate off after setup | Within about 20 s it names the gate. A swapped battery is spotted in about 3 s and the gate rejoins |
| A4 | Cancel, or choosing another set, is overridden by the old gate | Switch the gate off, tap Cancel while "Reconnecting", switch it on | The newest choice wins |
| A5 | A forgotten rest rep is saved by the next Timer runner | Modes, start a rest rep, leave it, time someone on the Timer | Starting anything stops the other modes |
| A6 | Splits under 0.1 s, or negative, saved | Break both beams at almost the same moment | Not saved |
| A7 | After a dropped link the clock freezes on a number that looks like a result | Switch the connected gate off mid-rep | It says the phone lost the gate and the rep was not timed |
| A8 | Start set and Start rep work with no gate ready, and record nothing | Modes, one gate, tap Start set | Disabled, with the reason |
| A9 | Connect fails in silence | Tap Connect with Bluetooth off, or with the gates off | One line says why |

Only on gate-v3, also fixed: a pending start signal survived starting another mode; a start waiting
on the sensors survived a dropped link; a lost gate kept showing its old battery level.

## Faults in my own fixes
I reviewed the fixes above as if someone else had written them. All of these were mine, and all are now
fixed on the same branches, each with a test that fails without the fix.

| # | Fault | What it would have done | Where |
|---|---|---|---|
| R1 | The F3 fix made F12 worse: it believed any gate that answered a clock request | With a third gate switched on, the clocks were wrong at 21 of 40 moments instead of a3's 13, though for 1 s rather than 10 s | g2-b2, b3 |
| R2 | The app rejoined a restarted gate and believed "synced" at once | On a3 the other gate can use the old clock for about 4 s more (10 s at most). A run in that time could be **saved with a nonsense time.** The app now waits 10 s | App |
| R3 | The F10 and F11 fixes repeated one sensor command until it was answered | If the sensor's reply was lost, it stayed at 100 readings a second | g2-b2, b3 |
| R4 | Tapping Retry while a gate was off | Its return was never noticed | App |
| R5 | A gate back in range was set up again from scratch | A rep in progress could be withheld as "not synced" | App |
| R6 | Two attempts to connect to the same gate (double tap, or Cancel then Connect) | The first to finish hung up the other's link | App |
| R7 | Cancel during a scan did not stop it | The app connected anyway | App |
| R8 | Heartbeats arriving in one batch after the phone slept | Read as a restarted gate | App |
| R9 | The "phone lost the gate" note | Came back on screen after a later good rep | App |
| R10 | The queue for phone commands had no safeguard between the gate's two processors | In theory, a half-written command. Never seen | g2-b2, b3 |
| R11 | The R3 fix still had a hole: "power saving off" missed by the sensor, "250 Hz" answered | The gate stopped asking and the sensor stayed at 10 readings a second for the whole rep | g2-b4 |

R11 was found later, while making b5. Test: `ps-off-missed`.

Looked at and left: extra status requests can still push out one display command on a3, which holds only
one. The display may then not follow the app for that rep. Timing is not affected, and a4 fixes it.

## Old and new together

| Pair | Result |
|---|---|
| Old app, new gate | Both sensors stay at 250 a second, because the gate cannot tell when an old app is timing (simulated) |
| New app, a3 gate | Messages read correctly and no v3-only feature appears (app test) |
| One a3 gate, one g2 gate | The g2 gate stays at 250 and they time together (simulated). The a3 gate keeps its own faults |

## Checked and fine
- With no display in use, a crossing is stamped 3 ms after the beam breaks on average and 5 ms at
  worst, on every build. Both gates are alike, so it mostly cancels out in a split.
- Leaving power saving takes about 100 ms after "start timing", on both gates.
- Split maths is right across the 71-minute rollover of the gate clock, in every mode.
- No message of any type or length makes the app crash or invent a feature.
- The detection rule is identical in every build.

## Weak spots fixed in g2-b5
| # | Was | Now | Tests |
|---|---|---|---|
| W1 | If a sensor had not confirmed full speed after 2.5 s, the app armed anyway and only the log said so | Nothing is armed. The app says which gate, with Try again. A rest rep, which starts on the tap, is stopped instead | `verify-sensors`, `ready-flags` |
| W2 | B1 showed ACTIVATED at once, while the sensors were still waking | STARTING until both are at full speed, then ACTIVATED | `b1-start`, `b1-slow`, `b1-partner-slow`, `b1-race`, `b1-sensor-dies` |

The 60 s dim and 5 min off timers now have tests too: `oled-timers`, `oled-settings`.

## Found in the review of b7 to b11 (fixed in g2-b12)
| # | Fault | What it did | Since | Test |
|---|---|---|---|---|
| V1 | After a gate had shown a run from the app, the next button 2 run was still treated as the app's | No quiet beep at "release to start", and a finish beep still due from the app run was not cancelled | b7 | `beeps-b2-after-app` |
| V2 | A gate that restarted between start and finish came back on a different clock | A button run could be saved as 0.000 s, or as about half an hour if the gates had been on for over 36 minutes. Now it shows "run timed out" and saves nothing | Before b6 | `off-mid-run-1` to `4` |

If the gate that restarts is not the one keeping time, and it is back in step before the finish, the run is still
timed (2 to 3 ms out in the simulator). Also checked, no fault found: a battery going low during a run (silent,
time unchanged, warning after the finish beep; `battery-run`) and settings kept across a restart.

With older gates: a v2-board gate on b6 or b7 does not play the finish and armed beeps for its partner, and any older
build still has V2 when it is the gate you press the button on. Reflash both gates of a pair. The field build a3, and a4, have V2 too: they have the same code and no fix.

## Found and not fixed
- App: for about 3 s after the time-keeping gate restarts, if it had been on for over 36 minutes, a nonsense long
  split could be saved. The app has no upper limit on a split.
- Continuous sets have no finish beep. A v2 gate that starts a button run gives its v3 partner no finish beep.
- The gate never switches itself off on a low battery. Only the supply board can protect the cell.
- B2 runs (Mode 2) do not wait for the sensors. Holding B2 wakes them, so they normally have the hold and the
  run to the first gate to do it in.
- If a sensor slows or stops while a rep is already running, the app does not say so.
Each needs a decision or a bigger change. See `QUESTIONS.md` and `APP-STATES.md`.
- A crossing made while the phone is disconnected is never recovered.
- A false start on the start signal is not caught.
- "Go" still sounds if the phone disconnects during the wait.
- A dead sensor is not reported in the app until you try to start a rep (g2-b5). On a3 and a4, not at all.
- After the time-keeping gate restarts mid-set, later laps in that set can be ignored.
- If the time-keeping gate is retired and never returns, the other waits for it until restarted
  (question 10).
- Old v1 clock messages are still sent on connect. Harmless, and already deferred to 1.1.
