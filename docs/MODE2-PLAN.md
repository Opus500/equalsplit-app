# Mode 2 from the phone: agreed plan

Agreed 2026-12-31. Nothing here is built yet. Order: 1. screen cleanup, 2. firmware and
simulator tests, 3. Mode 2 in the app. Louis looks at 1 on his phone before 2 starts.

## What the coach sees

- On the Timer, a choice: **Starts on: First gate | GO beep**.
- Start, then a delay, "on your marks", a delay, "set", a delay, GO. Three beeps, all from the
  start gate. Timing starts exactly at GO. A Cancel button shows for the whole countdown.
- Each delay is a fixed number of seconds or a random range (min to max), and adjustable:

| Delay | Default |
|---|---|
| Start to "on your marks" | 10 s |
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
  the current athlete and drill. On by default, for button 2 only. Button 1 runs keep their
  setting.

## Gates without a buzzer

Only the start gate needs one, so in a mixed pair the v3 board should be the start gate. With no
buzzer, GO beep is shown as unavailable, with the reason. Button 2 still works.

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
- Planned name `gate-g2-b13-mode2`. b13 is also used by the 8-set build (`gate-g2-b13-sets8`), so
  one of them needs a new number before either is flashed.
