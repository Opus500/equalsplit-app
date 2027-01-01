# Mode 2 from the phone: agreed plan

Agreed 2026-12-31, and built the same day on `feature/ui-cleanup-mode2`: firmware
`gate-g2-b14-mode2` and the app. Tested in simulation only. Not yet tried on real gates; the
bench tests are in section 2b of `GATE-V3-TEST.md`. Frames: `BLE-CONTRACT.md`.

**Added in `gate-g2-b15-starts`: Quick start.** A third choice beside Mode 1 and Mode 2: press Start, wait, one GO
beep. "Wait before GO" is fixed (1 to 30 s) or random, default random 2 to 4 s, and is remembered. Gate 1
crossed in the last 2 s before GO is a likely false start; anything earlier is ignored. Personal bests are shared
with Mode 2. From b15 the app sends the list of beeps and waits, so other starts need no new firmware.

## What the coach sees

- On the Timer, a choice: **Mode 1 | Mode 2**, with a line under it saying what it does. Mode 1
  starts the clock at the first gate, Mode 2 at the GO beep.
- Start, then a delay, "on your marks", a delay, "set", a delay, GO. Three beeps, all from the
  start gate. Timing starts exactly at GO. A Cancel button shows for the whole countdown.
- The first delay is a slider on the Timer, 0 to 30 s, and the last value is remembered. The other
  two are in Mode 2 settings, each fixed or random (min to max):

| Delay | Default |
|---|---|
| Start to "on your marks" | 0 s |
| "On your marks" to "set" | 5 s |
| "Set" to GO | random, 1.5 to 3 s |

- GO must be clearly different. The buzzer is already at full loudness, so GO is much longer,
  and "on your marks" and "set" are short and a little quieter. Judge it by ear on a real gate.

## False start

- A crossing before "set" is ignored.
- A crossing between "set" and GO does not stop the run. It is labeled **Likely false start**.
- GO to gate 1 and gate 1 to gate 2 are still timed, using the first gate 1 crossing after GO.
- If the finish is crossed with no gate 1 crossing after GO, the last early gate 1 crossing is
  used: show gate 1 to gate 2, and how early that crossing was.
- Labeled runs are saved but never count as a personal best.

## Saving and comparing

- GO-beep times include the athlete's reaction, so they are kept apart from normal runs in
  charts and personal bests. (Today's start-signal runs are mixed in; that changes too.)
- Runs started with button 2 on the gate save by themselves while the phone is connected, with
  the current athlete and drill. Button 1 runs always save too, with no athlete. There is no
  setting for either (Louis, after testing on real gates).
- This needs b14 on the gates. On older firmware the app cannot tell the buttons apart, so a
  button 2 run is saved as gate 1 to gate 2, with no athlete.

## Gates without a buzzer

Only the start gate needs one, so in a mixed pair the v3 board should be the start gate. With no
buzzer, Mode 2 is shown as unavailable, with the reason. Button 2 still works.

## Firmware (v3 boards)

- Extend START_SIGNAL (0x3A) with the "on your marks" beep and the delays. The firmware accepts
  longer frames already (length 6 or more); `max = 0` still cancels.
- Cancel the countdown if the phone connection is lost before GO.
- Tell the app the moment button 2 is released. Today the app gets the press only, and that looks
  the same as button 1, so the run would be saved as gate 1 to gate 2.
- All 8 bits of the caps2 byte are used. Report support through the firmware version in GATE_INFO
  or a second flags byte.
- A ninth sound changes the size of the saved sound block and the GATE_INFO rotation. Old saved
  sounds must survive the update.
- On older v3 firmware the app offers "set" and GO only.
- Named `gate-g2-b14-mode2`, because b13 is the 8-set build (`gate-g2-b13-sets8`). b14 is built on
  b12 and does **not** contain the 8 sets; b13 does not contain Mode 2. They have to be combined
  before a batch of boards can have both.
- An a3 gate holding the phone drops commands it does not know, so the start command travels
  inside SET_PARAM, which a3 passes on. In that pair a lost phone does **not** stop the countdown.
