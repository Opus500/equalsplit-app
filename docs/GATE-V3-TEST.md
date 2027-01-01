# Gate v3 (gate-g2): bench test checklist

Firmware: `firmware/gate-g2/gate-g2.ino`, FW_BUILD `gate-g2-b16-update` (not to be confused with the field build `gate-g1-a3`). Firmware and app: branch `feature/gate-ota`.
New v3 board? Do `V3-BRING-UP.md` first.
None of this has run on hardware yet. Every line is something to observe, not something known.

Serial at 115200. Commands: `HWREV?`, `HWREV 3`, `LOOPSTAT`, and the bring-up tests in `V3-BRING-UP.md`.

## 0. Flashing and provisioning
- [ ] Arduino IDE: Tools > Partition Scheme > **Minimal SPIFFS (1.9MB APP with OTA/128KB SPIFFS)**, and Tools > Erase All Flash Before Sketch Upload > **Disabled**. (The sketch will not compile on any other scheme.)
- [ ] Flash a unit that already has `HWREV 3` and a changed setting (e.g. beeps off) from an earlier g2 build on the old partition table: after flashing gate-g2-b16-update on Minimal SPIFFS, `HWREV?` still says 3 and the setting is kept.
- [ ] The boot line reads `[boot] EqualSplit gate-g2-b16-update ...`, and a unit that was never provisioned shows `[boot] hw rev 2 (NVS)`.
- [ ] On each **v3** board: `HWREV 3` prints "saved — rebooting", and the boot line then shows `hw rev 3`. It survives a power cycle.
- [ ] Restore defaults (from the Lab, or B1 held at boot) does **not** change `HWREV?`.
- [ ] At boot: `[luna] power saving off confirmed` and `[luna] 250 Hz confirmed`. If either says NOT confirmed, note the unit.
- [ ] `LOOPSTAT` while idle and connected to the old app: `luna_fps` ≈ 250, `luna=normal`, `rate250=confirmed`. **This is the first measurement of the rate the gates actually run at.** a3 sent the 250 Hz command at boot but never checked it.

## 1. v2 board (hw rev 2): must behave like a3
- [ ] Standalone M1 and M2 runs time and display exactly as on a3.
- [ ] No buzzer on GPIO13. GPIO25 behaves as on a3 (BUZZER_FIRE from the Lab drives it, as before).
- [ ] New app: no battery line under the gate header, no Gates section in Settings, and the Timer button reads "Arm gate".
- [ ] The OLED dims after 60 s idle and turns off after 5 min, and a button press wakes it. *This is a deliberate change from a3; confirm you want it on v2 boards.*

## 1b. OLED (both boards)
- [ ] Dimmed or off, the display wakes at once on: a button press, a beam break, a new result, and an ARM from the app. A result never appears on a dim or blank screen.
- [ ] While a run is armed or running (standalone or app), the display never dims or turns off.
- [ ] Time it from the last button press with a stopwatch: dim at 60 s, off at 5 min.

## 2. v3 board (hw rev 3)
- [ ] Power-on: one quiet beep.
- [ ] Battery: `LOOPSTAT batt_mv` is within about 50 mV of a meter on the cell, and `batt_pct` is plausible. From a full charge it falls about evenly to 0 (`BATTERY-CURVE.md`).
- [ ] OLED: after 5 or more button-only runs, both modes, the ready list never touches the batteries. `THIS` is the gate you are looking at, `OTHER` its partner; swap sides and check.
- [ ] Low battery: below 3.70 V you get `low=1`, three beeps, that gate's battery on the OLED ready screen turns white with `!` in place of `%`, and an orange "low" in the app. It clears at 3.80 V.
- [ ] Buzzer (passive, every tone 2000 Hz, so sounds differ by rhythm): one quiet beep when armed, one loud long beep when button 2 is released, two quiet beeps on BOTH gates about 1 s after the finish, one long quiet one on a timeout. Nothing as the runner passes either gate. Can you tell them apart, and are the loud ones loud enough outdoors?
- [ ] Is the quiet beep right? It has never been heard. If it is too faint or too loud, change `QUIET` near the top of the sketch (102 = 10%; 511 is full).
- [ ] Settings → Gates → Beep sounds: for each of the nine, change pitch, length and number, and tap Test beep. Both gates play it. Reset to default and Reset all beeps restore them. Switch both gates off and on: the changes are kept, and B1/B2 runs with no phone use them.
- [ ] Arm a rep, open Settings: the beep controls are greyed out.
- [ ] Do the same with the app: one quiet beep on the start gate at Arm, two on both gates about 1 s after the finish. Discard, or arm again, within that second: no beeps.
- [ ] Settings → Gates → Beeps off silences the feedback beeps; turning it back on restores them. The setting survives a power cycle.

## 2b. Mode 2 and Quick start (b15 or later on both gates, v3 board as the start gate)
- [ ] Timer → Mode 2 → Start, with the slider at 0: one short beep at once, 5 s, one short beep, 1.5–3 s, one long loud beep. With the slider at 10, "On your marks in 10" counts down first. The words on the phone change with the beeps.
- [ ] By ear, outdoors, from where the athlete stands: GO is clearly different, and the first two are loud enough. Pitch, length and number can be changed in Settings → Gates → Beep sounds.
- [ ] Run through both gates. The time shows GO → Gate 1 and Gate 1 → Gate 2, and is saved with the current athlete and drill, tagged **Mode 2** in History. Its personal best is separate from Mode 1 runs.
- [ ] Settings beside the slider → make each time fixed, then random. The beeps follow. Close and reopen the app: the slider and both times are kept.
- [ ] Cancel before "on your marks", before "set" and after "set". No more beeps each time.
- [ ] Turn off Bluetooth on the phone during the countdown. No GO beep.
- [ ] Cross gate 1 before "set": nothing happens. Cross it between "set" and GO, then again after GO: the run is saved as **Likely false start**, timed from GO.
- [ ] Cross gate 1 only between "set" and GO, then the finish: gate 1 to gate 2 is shown, and how early the crossing was. Neither kind counts as a personal best.
- [ ] Button 2 with the phone connected: saved once, with the current athlete and drill, and the lineup moves on. Button 1: saved with no athlete, and the lineup stays.
- [ ] Switch the start gate off during the countdown: the app says the start was cancelled. It does not wait forever.
- [ ] Put a v2 board at the start: Mode 2 is dimmed and the app says why.
- [ ] Quick start → Start: nothing for 2 to 4 s, a different time each run, then one long loud beep. The phone says "Wait for GO" and shows no number. Saved with the tag **Quick start**.
- [ ] Quick start → Settings → Fixed: a slider appears on the Timer and the wait follows it. Close and reopen the app: the mode and the wait are kept.
- [ ] Quick start, fixed 6 s: cross gate 1 after about 2 s: ordinary run. Cross it about 1 s before GO: **Likely false start**.
- [ ] Quick start: Cancel during the wait, and turn off Bluetooth during the wait. No GO either time.
- [ ] One gate on b14 and one on b15, phone on the b14 gate, b15 at the start: Mode 2 and Quick start both work. With b14 at the start, Quick start is dimmed and says why, and Mode 2 works.
- [ ] v3 on b15 at the start, a3 at the finish, phone connected to the a3 gate: the three beeps still come. Turning off the phone does not stop them in this pair (known).
- [ ] Compensation: at 2 m, Mode 2 settings → Advanced says 0.006 seconds. Check a run's total against a reference time.

## 3. Mixed pair (one v2 board and one v3 board, both on gate-g2)
- [ ] Times normally, both in the app and standalone.
- [ ] The app shows a battery only for the v3 gate.
- [ ] If the v2 gate has an OLED, its ready screen shows only `OTHER`, a battery icon and the percent, for its v3 partner.

## 4. The four app/firmware combinations
- [ ] **New app + v3:** everything in §2.
- [ ] **New app + v2 board:** the app checks in §1.
- [ ] **New app + a3 firmware:** looks exactly like today (no battery, no Gates section), and drills time.
- [ ] **Old (store) app + gate-g2:** no crash, no misparsed values. Timer and every drill time correctly, and `LOOPSTAT` shows `luna=normal` and `arm_seen=0` for the whole session.
- [ ] **a3 partner + g2 partner** (one gate not yet reflashed): times normally, and the g2 gate stays at `luna=normal` throughout.

## 5. TF-Luna mode switching
- [ ] New app, connected, a timing screen open but **nothing started**, for more than 10 s: **both** gates show `luna=power-saving`, `luna_fps` ≈ 10, `armed=0`.
- [ ] Start a rep (Arm gate): the header shows "starting sensors…" briefly, then the rep arms. **Record `wake_ms` on both gates** (LOOPSTAT, or the `[luna] back to 250 Hz N ms` line): this is the start-to-250 Hz time. The app log shows the same wait as "sensors at 250 Hz after N ms".
- [ ] Repeat for every mode and record `wake_ms` each time: Timer, L Drill, Shuttle, Continuous, start signal. Each must show `armed=1` and 250 Hz on both gates before the start beam can count.
- [ ] Repeats with rest: the rep starts on the tap with no wait (its start is the tap); both gates are at 250 Hz well before the crossing.
- [ ] L Drill with the athlete already standing in the start gate: they leave immediately after Arm. Does the start register correctly? This is the case most sensitive to `wake_ms`.
- [ ] Finish or cancel a rep: `armed=0`, power saving 10 s later. Between reps of the same drill the gates go to power saving after 10 s and wake on the next start.
- [ ] Kill the app mid-rep: the bridge drops `armed` within 90 s and goes to power saving.
- [ ] Disconnect the phone (or walk away): power saving after 10 s. Then a standalone B1 arm: both gates go to 250 Hz (the partner via GATE_INFO) before the athlete reaches the beam.
- [ ] B1 with both gates asleep: the display says STARTING, then ACTIVATED (and beeps on v3). It takes a fraction of a second. Do it 10 times.
- [ ] **A sensor that will not start (b5).** Unplug the finish gate's sensor and wait 5 s. In the app, Arm: after 2.5 s it says "Not started" and names the finish gate, and nothing is armed. Plug it back in, wait 3 s, tap Try again: it arms.
- [ ] The same with B1: it stays on STARTING, and after 3 s says "Other sensor is slow". Plug the sensor in: ACTIVATED by itself. B1 cancels it while it waits.
- [ ] Arm in the app, then unplug a sensor before anyone runs: within about 3 s the app says "Rep stopped" and names the gate.
- [ ] Repeats with rest, sensor unplugged: the rep starts on the tap, then stops after 2.5 s with the same message. Nothing is saved.
- [ ] **No false alarms:** 30 ordinary reps across all modes, some after a rest of over 10 s. "Not started" never appears. If it does, note `luna_fps` from `LOOPSTAT` on both gates: a sensor that really runs under 200 a second is now refused.
- [ ] After any wake, LOOPSTAT never shows `rate250=unconfirmed`.

## 6. Timing accuracy unchanged
- [ ] Ball-drop rig, 20 drops at 250 Hz, gate-g2 against the same rig on a3: the means agree within the ±4–5 ms band in contract §14.
- [ ] `LOOPSTAT max_loop_us`, idle and during a run, on gate-g2 against a3: note the worst value. A loop period over 4 ms (one Luna frame) means a frame can wait a whole loop before it is timestamped.
- [ ] Optional: build with `-DEQ_CPU_80MHZ=1` and repeat both checks. Keep 80 MHz only if both are unchanged.
- [ ] **Outdoor range at 250 Hz in direct sunlight.** Still open, because the Benewake manual couldn't be read from here. Check that the beam breaks reliably at your mounting distance in direct sun at 250 Hz. If it doesn't, compare against 100 Hz.

## 6b. The b2 to b4 fixes (bug numbers from `BUG-AUDIT.md`)
- [ ] F1/F2: ball-drop rig on the **Timer**, 40 drops, once with the display on the finish gate and once with it on the start gate. Pass: every split within 7 ms of the middle value on b4. `BALL-DROP.md` has a sheet for a3 and a4, and what each result means.
- [ ] F1: the running clock on the OLED still looks smooth, with no tearing you would notice.
- [ ] F3: during a session, switch the gate that says `role=master` in `PEERS` off and on. Wait for the green dot at the top, then time a run. The result is sensible.
- [ ] F4: arm with B1 and leave it for 10 minutes. It is still armed.
- [ ] F8/F9: detection distance 2.5 m and `AUTO_OFF_MIN` 1. The gate stays awake while used, sleeps when left alone, and still says 2.5 m after B1 wakes it.
- [ ] R1: with a pair in use, switch on a third gate on the same set number. Splits stay sensible.
- [ ] F11: unplug and replug the sensor during a rep. `LOOPSTAT` is back to about 250 frames a second within a few seconds.

## 6c. The b12 fixes
- [ ] Do a run from the app, let the gates show the result, then hold and release button 2: quiet beep at "release to start", loud beep on release.
- [ ] Start a button 1 run, switch the other gate off and on, then break its beam: either a sensible time or "run timed out". Never 0.000.
- [ ] Do that again the other way round (switch off the gate whose button you pressed). Its run is lost, and the other gate carries on working.

## 7. Power
- [ ] Current draw (meter on the cell): normal, power saving, and OLED off.
- [ ] Auto-off never fires while a run is armed or running, even past the idle time.
- [ ] Auto-off: set `AUTO_OFF_MIN` with SET_PARAM. The gate deep-sleeps after the idle time, B1 wakes it, it boots normally, and `[luna] power saving off confirmed` appears on wake.

## Can't be verified without hardware
- ADC accuracy and the % curve
- Buzzer loudness and tone
- Whether the TF-Luna's reply to the 0x35 command matches what the code expects (`ID 0x35` with the value echoed)
- Wake time
- Loop timing at 240 vs 80 MHz
- Deep-sleep current
- Sunlight range at 250 Hz
- Timing accuracy against a3

## 8. Live distance preview and "Something is in front of the gate"
The detection-distance slider and its outdoor tests are in `DETECTION-DISTANCE-TEST.md`.
- [ ] Settings → Gates, both gates on g2: each slider shows a live line within a second ("2.4 m, clear" / "0.8 m, would trigger"), about 10 updates a second, for the gate the phone **is** and **is not** connected to.
- [ ] Point a gate at open sky: "Nothing in range". In direct low sun into the lens: "Too much sunlight" (strength 65535).
- [ ] Drag the slider past a wall: the line flips to "would trigger" as the thumb passes the wall's distance, before release.
- [ ] Leave something inside the cutoff for 2 s: the "Something is sitting inside this distance" note appears, and goes when it is moved.
- [ ] Close Settings / background the app / disconnect: `LOOPSTAT` and the serial show the preview stop within 5 s. Kill the app with Settings open: the gate stops by itself within 5 s.
- [ ] With Settings open, start a rep from the Timer underneath (open Settings over it after arming): the preview stops at once, the sliders lock, and the sensors are confirmed at 250 Hz before the rep arms.
- [ ] With the gates in power saving (10 Hz): the preview still updates (about 10 a second).
- [ ] Stand in the start gate's beam for 3 s on the Timer or Modes tab: "Something is in front of the start gate" appears under the gate header; step out and it clears. Same for the finish gate. It must never cancel or block a rep — arm and run through while it shows.
- [ ] Same test with the gates in power saving (10 Hz).
- [ ] An a3 gate in the pair: no live line for it, the slider still works, no warning for it.
- [ ] Old app + gate-g2-b16-update: works as today (no preview is ever started).
