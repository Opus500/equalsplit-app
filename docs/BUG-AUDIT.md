# Bug audit: detect-distance and gate-v3

Checked: timing accuracy, start/finish sync, reconnects, low-power wake-up, saved settings, old app
with new gate, new app with old gate.

**How to read the evidence.** Nothing here has run on a real gate yet.
- *Simulated*: the real `.ino` file was compiled on the PC and run against fake hardware (two gates
  with their own clocks, a sensor, radio, storage and Bluetooth). The timing figures depend on
  assumed costs for a display redraw (27 ms) and a radio send (0.06 ms), so treat them as a guide.
- *App test*: the app's own code was run against fake gates.
- *Read*: found by reading the code, not reproduced.

Run them with `node scripts/verify-firmware.mjs`, `node scripts/verify-session.mjs` and
`node scripts/verify-timing.mjs`. The first needs a C++ compiler (`pip install ziglang`).

Fixes are on two branches: `fix/detect-distance-audit` (app) and `fix/gate-v3-audit` (the same app
fixes, plus firmware). `gate-g1` was not changed, so **the firmware bugs marked a3 are still in your
field units.**

## Gate firmware

| # | Bug | In a3? | In g2-b1? | Now (g2-b3) |
|---|---|---|---|---|
| F1 | Crossings stamped late while the display redraws | Yes, simulated | Yes | Fixed |
| F2 | The two gate clocks drift apart by up to 13 ms | Yes, simulated | Yes | Fixed |
| F3 | A restarted gate leaves its partner on the old clock | Yes, simulated | Yes | Fixed |
| F4 | A gate armed with B1 disarms itself | Yes, simulated, rare | Yes, often | Fixed |
| F5 | Phone commands sent close together are lost | Yes, read | Yes | Fixed |
| F6 | "Start timing" forgotten as it arrives | No | Yes | Fixed |
| F7 | False "something is in front of the gate"; display blanks on a crossing | No | Yes | Fixed |
| F8 | Auto-off sleeps too early | No | Yes | Fixed |
| F9 | Waking a gate with B1 wipes its settings | No | Yes | Fixed |
| F10 | Sensor left at 10 readings a second during a rep | No | Yes | Fixed |
| F11 | Sensor stuck at 100 readings a second after a power dip | Likely, read | Yes | Fixed |

### F1. Crossings stamped late while the display redraws
Drawing the running clock blocked the gate for about 27 ms, ten times a second. A crossing in that
gap was stamped when the drawing ended.

Timer, 40 simulated runs each. "Off" means more than 5 ms from the true split:

| Display on | a3 off | a3 worst | b3 off | b3 worst |
|---|---|---|---|---|
| Both gates | 8 of 40 | 31 ms | 0 | 4.1 ms |
| Start gate only | 7 of 40 | 12 ms | 0 | 3.3 ms |
| Finish gate only | 11 of 40 | 24 ms | 0 | 3.4 ms |

With a display only on the start gate, the error comes from F2, not from a late stamp.

- **Affects:** the Timer, and runs started with B1. Modes drills do not turn on the gate's running
  clock, so they should not be affected.
- **Reproduce:** ball-drop rig, Timer, display on the finish gate, 40 drops on a3. Most agree and a
  few are 10–30 ms long. Repeat on b3.
- **Test:** `gate-times`.

### F2. The two gate clocks drift apart by up to 13 ms
Every 10 s a gate threw away its best clock reading and accepted the next one, however delayed. If
the partner was redrawing at that moment, the clock was wrong for a second or more.
- **Reproduce:** as F1, but with the display on the start gate only. Runs a few seconds apart
  disagree by about 10 ms.
- **Test:** `clock-1` to `clock-7`. On a3 the worst was 13.1 ms; on b3 it is under 0.5 ms.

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
- **Test:** `standalone`.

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
  second on b1 and about 250 within a few seconds on b3.
- **Tests:** `ps-echo-lost`, `luna-reset`.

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

## Old and new together

| Pair | Result |
|---|---|
| Old app, new gate | Both sensors stay at 250 a second, because the gate cannot tell when an old app is timing (simulated) |
| New app, a3 gate | Messages read correctly and no v3-only feature appears (app test) |
| One a3 gate, one g2 gate | By design the g2 gate stays at 250. Read, not simulated |

## Checked and fine
- With no display in use, a crossing is stamped 2 ms after the beam breaks on average and 4 ms at
  worst, on both a3 and b3.
- Leaving power saving takes about 100 ms after "start timing", on both gates.
- Split maths is right across the 71-minute rollover of the gate clock, in every mode.
- No message of any type or length makes the app crash or invent a feature.
- The detection rule is identical in b1 and b3.

## Found and not fixed
Each needs a decision or a bigger change. See `QUESTIONS.md` and `APP-STATES.md`.
- A crossing made while the phone is disconnected is never recovered.
- A false start on the start signal is not caught.
- "Go" still sounds if the phone disconnects during the wait.
- A dead sensor is not reported in the app.
- After the time-keeping gate restarts mid-set, later laps in that set can be ignored.
- If the time-keeping gate is retired and never returns, the other waits for it until restarted.
- At 10 readings a second a very quick break can be missed in the moment before a B1 start wakes the sensor.
- Old v1 clock messages are still sent on connect. Harmless, and already deferred to 1.1.
