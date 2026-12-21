# Gate v3 (gate-g2): bench test checklist

Firmware: `firmware/gate-g2/gate-g2.ino`, FW_BUILD `gate-g2-a1`. App: branch `feature/gate-v3`.
None of this has run on hardware yet. Every line is something to observe, not something known.

Serial at 115200. Commands: `HWREV?`, `HWREV 3`, `LOOPSTAT`.

## 0. Flashing and provisioning
- [ ] The boot line reads `[boot] EqualSplit gate-g2-a1 ...`, and a unit that was never provisioned shows `[boot] hw rev 2 (NVS)`.
- [ ] On each **v3** board: `HWREV 3` prints "saved — rebooting", and the boot line then shows `hw rev 3`. It survives a power cycle.
- [ ] Restore defaults (from the Lab, or B1 held at boot) does **not** change `HWREV?`.
- [ ] At boot: `[luna] power saving off confirmed` and `[luna] 250 Hz confirmed`. If either says NOT confirmed, note the unit.
- [ ] `LOOPSTAT` while idle and connected to the old app: `luna_fps` ≈ 250, `luna=normal`, `rate250=confirmed`. **This is the first measurement of the rate the gates actually run at.** a3 sent the 250 Hz command at boot but never checked it.

## 1. v2 board (hw rev 2): must behave like a3
- [ ] Standalone M1 and M2 runs time and display exactly as on a3.
- [ ] No buzzer on GPIO13. GPIO25 behaves as on a3 (BUZZER_FIRE from the Lab drives it, as before).
- [ ] New app: no battery line under the gate header, no Gates section in Settings, and the Timer button reads "Arm gate".
- [ ] The OLED dims after 60 s idle and turns off after 5 min, and a button press wakes it. *This is a deliberate change from a3; confirm you want it on v2 boards.*

## 2. v3 board (hw rev 3)
- [ ] Power-on chirp.
- [ ] Battery: `LOOPSTAT batt_mv` is within about 50 mV of a meter on the cell, and `batt_pct` is plausible. Calibrate the table in `battPercentFromMv()` against a full discharge.
- [ ] Low battery: below 3.50 V you get `low=1`, a low-battery beep, `!` on the OLED, and an orange "low" in the app. It clears above 3.60 V.
- [ ] Buzzer: an armed beep on B1 arm, a finish beep on a result, an error beep on a timeout. Is it loud enough outdoors? Try both the buzzer and the speaker.
- [ ] Settings → Gates → Beeps off silences the feedback beeps; turning it back on restores them. The setting survives a power cycle.
- [ ] Start signal (Settings → Gates → Start signal on, with a v3 start gate): "Start signal" → set beep → 1.5–3 s pause → go beep → run. The time is saved as a Reaction run with Go → Gate 1, Gate 1 → Gate 2, and Go → Gate 2.
- [ ] Compensation: at 2 m the Settings note says 5.8 ms. Check a run's total against a reference time.
- [ ] Cancel during "Set…" stops the go beep.

## 3. Mixed pair (one v2 board and one v3 board, both on gate-g2)
- [ ] Times normally, both in the app and standalone.
- [ ] The app shows a battery only for the v3 gate.
- [ ] If the v2 gate has an OLED, it shows `G2 nn%` for its v3 partner's battery.

## 4. The four app/firmware combinations
- [ ] **New app + v3:** everything in §2.
- [ ] **New app + v2 board:** the app checks in §1.
- [ ] **New app + a3 firmware:** looks exactly like today (no battery, no Gates section), and drills time.
- [ ] **Old (store) app + gate-g2:** no crash, no misparsed values. Timer and every drill time correctly, and `LOOPSTAT` shows `luna=normal` and `arm_seen=0` for the whole session.
- [ ] **a3 partner + g2 partner** (one gate not yet reflashed): times normally, and the g2 gate stays at `luna=normal` throughout.

## 5. TF-Luna mode switching
- [ ] New app, connected, on the Roster tab (not timing) for more than 10 s: **both** gates show `luna=power-saving` and `luna_fps` ≈ 10.
- [ ] Switch to Timer or Modes: both gates go back to `luna=normal` and `luna_fps` ≈ 250. **Record `wake_ms`**, the measured time from power saving off to sustained 250 Hz. This is the number you asked for.
- [ ] Repeat for every mode: Timer, L Drill, Shuttle, Continuous, Repeats with rest, and start signal. Before the first rep, each must show `armed=1` on the bridge and 250 Hz on both gates.
- [ ] Open Settings or History over a timing tab: the gates disarm and go to power saving after 10 s. Close it: back to 250 Hz.
- [ ] Background the app: disarm. Bring it back: re-arm.
- [ ] Kill the app while armed: the bridge drops `armed` within 90 s and goes to power saving.
- [ ] Disconnect the phone (or walk away): power saving after 10 s. Then a standalone B1 arm: both gates go to 250 Hz (the partner via GATE_INFO) before the athlete reaches the beam.
- [ ] After any wake, LOOPSTAT never shows `rate250=unconfirmed`.

## 6. Timing accuracy unchanged
- [ ] Ball-drop rig, 20 drops at 250 Hz, gate-g2 against the same rig on a3: the means agree within the ±4–5 ms band in contract §14.
- [ ] `LOOPSTAT max_loop_us`, idle and during a run, on gate-g2 against a3: note the worst value. A loop period over 4 ms (one Luna frame) means a frame can wait a whole loop before it is timestamped.
- [ ] Optional: build with `-DEQ_CPU_80MHZ=1` and repeat both checks. Keep 80 MHz only if both are unchanged.
- [ ] **Outdoor range at 250 Hz in direct sunlight.** Still open, because the Benewake manual couldn't be read from here. Check that the beam breaks reliably at your mounting distance in direct sun at 250 Hz. If it doesn't, compare against 100 Hz.

## 7. Power
- [ ] Current draw (meter on the cell): normal, power saving, and OLED off.
- [ ] Auto-off: set `AUTO_OFF_MIN` with SET_PARAM. The gate deep-sleeps after the idle time, B1 wakes it, it boots normally, and `[luna] power saving off confirmed` appears on wake.

## Can't be verified without hardware
- ADC accuracy and the % curve
- Buzzer and speaker loudness and tone
- Whether the TF-Luna's reply to the 0x35 command matches what the code expects (`ID 0x35` with the value echoed)
- Wake time
- Loop timing at 240 vs 80 MHz
- Deep-sleep current
- Sunlight range at 250 Hz
- Timing accuracy against a3
