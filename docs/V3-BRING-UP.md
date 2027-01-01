# v3 board bring-up test

Do this once per new board, in order. Firmware: `gate-g2-b15-starts` from `feature/ui-cleanup-mode2`. The commands
pass in the simulator but have not run on a real board. Pin numbers come from `gate-v3.kicad_pcb`.

You need a multimeter, a 3.3 V USB serial adapter, a charged cell with its 5 V supply, a second
gate, and a tape measure.

## 1. Before power

| Check | Pass | If not |
|---|---|---|
| Resistance, 5 V to GND (Battery1 pins 2 and 3) | Not a short, over about 100 Ω | Solder bridge; C4, D1 or Q1 the wrong way round |
| Resistance, 3.3 V to GND (PROG1 pins 2 and 1) | Not a short, over about 100 Ω | Solder bridge near U1 or U2 |
| C4 (220 µF) polarity | Minus stripe on the GND side | Refit it before powering |
| OLED module pin order | GND, VCC, SCL, SDA | Many 1.3" modules swap GND and VCC. Do not plug one in |
| TF-Luna cable | Sensor pin 1 goes to LUNA1 pin 1 | Some 6-pin cables are reversed end to end |

Battery1 is pin 1 = cell (sense only), pin 2 = **5 V from the supply board**, pin 3 = GND. A bare cell
on pin 2 will not run the board properly.

## 2. First power, sensor and display unplugged

| Measure | Pass |
|---|---|
| Battery1 pin 2 to GND | 4.75–5.2 V (the sensor's maximum is 5.2) |
| PROG1 pin 2 to GND | 3.20–3.40 V |
| Battery1 pin 1 to GND | The same as the cell |
| U2 after a minute | Warm at most, not hot |

Switch off, fit the sensor, display and buzzer, and switch on again.

## 3. Flash
1. Connect the adapter: GND to PROG1 pin 1, adapter **RX to pin 3**, adapter **TX to pin 4**. Leave
   pin 2 empty and run the board from its battery. The adapter cannot power the sensor or buzzer.
2. Arduino IDE: Partition Scheme **Minimal SPIFFS (1.9MB APP with OTA/128KB SPIFFS)**, Erase All Flash
   Before Sketch Upload **Disabled**.
3. Hold **Boot**, tap **Reset**, release Boot, then upload. Tap Reset when it finishes.
4. Serial Monitor: **115200**, line ending **Newline**. Without Newline no command gets an answer.
5. Tap Reset. Pass: `[boot] EqualSplit gate-g2-b15-starts ...`
6. Send `HWREV 3`. It restarts. Pass: `[boot] hw rev 3 (NVS)` and one quiet beep.

## 4. Run the tests
Commands work in capitals or lower case. They answer BUSY while a run is armed or an old app is
connected. Start with `TEST`, which checks everything it can without you.

| Command | What it does | Pass |
|---|---|---|
| `TEST` | Battery, sensor, display, buttons at rest, other gate | `TEST: ALL PASS`. With no second gate on, only PEERS fails |
| `BATT` | Reads the cell | `pin_mv` is half the cell, within 5%. 3.90 V reads 1850–2050 |
| `BATTCAL 3987` | Saves a calibration. Use your meter's reading in millivolts | `PASS`, `cal` between 0.900 and 1.100 |
| `BUZZ` | Three equal quiet beeps at 2000 Hz | You hear all three, clean, then silence |
| `LUNA` | Sensor speed and last reading | 240–260 frames/s, or 8–12 when idle; `bad/s` 0 or close to it |
| `WATCH` | Live distance for 30 s | See section 6 |
| `OLED` | Lights every pixel for 3 s | No dark lines or dots |
| `BTN` | Waits 15 s for both buttons | `BTN PASS` after you press and release B1 and B2 |
| `PEERS` | Lists the other gates it hears | `PEERS PASS`, `synced=yes` |

`BTN` presses also do their normal job, so the gate may beep or arm. Press B1 again to disarm.

## 5. Calibrate the battery
1. Measure the cell at Battery1 pins 1 and 3 with the board running.
2. Send `BATTCAL` with that number in millivolts straight away.
3. Send `BATT`. Pass: `cell_mv` within 20 of the meter.
4. Repeat step 3 with the cell at a clearly different charge. Pass: within 40.
5. Tap Reset and send `BATT` again. `cal` is unchanged.

It refuses anything more than 10% off, because that means a wrong part, not a calibration. Restore
defaults keeps the calibration. `BATTCAL 0` clears it. The percentage comes from a real run-down
of two gates (`BATTERY-CURVE.md`).

## 6. Check the sensor
1. Point the gate at a light-coloured wall, 1.00 m by tape from the front of the sensor.
2. Send `WATCH`. Pass: `dist_cm` 90–110 and steady to within a few cm, `strength` above 100.
3. Repeat at 2.50 m. Pass: 240–260.
4. Put your hand in at half a metre. Pass: `beam=BROKEN`, then `clear` when you take it away
   (detection distance 1.0 m, wall further away than that).

## 7. Pairing
1. Switch on a second gate on the same set, within a few metres. Wait 10 s.
2. `PEERS` on both. Pass on both, with one `role=master` and one `role=follower`.
3. In the app, tap Choose set and pick the set. Pass: a green dot at the top, and a battery level for each v3 gate.
4. Time three runs by hand through both beams. Pass: three results, none marked not synced.

## If the sensor gives no data
Send `LUNA` and match the line.

**`no data at all`** (bytes/s = 0)
1. Is the board on its battery? From the serial adapter alone the sensor has no 5 V.
2. Measure LUNA1 pin 1 to pin 4 **with the sensor plugged in**: 4.75–5.2 V. If it drops when the
   sensor is plugged in, the 5 V supply is too weak.
3. Check the cable is not reversed: sensor pin 1 to LUNA1 pin 1.
4. Try a sensor and cable from a working gate. If that works, the first sensor or cable is bad.
5. Power off. Check continuity from LUNA1 **pin 3** to U1 pin 27 (GPIO16).
6. Check that sensor pin 5 is not grounded in the cable. Grounded means I2C mode, which is silent
   here. The board leaves pins 5 and 6 unconnected.

**`bytes but no valid frames`**
1. Reseat both ends of the cable, and check that GND (pin 4) is solid.
2. The sensor may have been set to another speed or format with Benewake's PC tool. Restore its
   factory settings there. This firmware never saves settings to the sensor.

**`it talks but does not listen`** (about 100 frames/s, `rate250=unconfirmed`)
- The wire from LUNA1 **pin 2** to U1 pin 28 (GPIO17) is open. The sensor runs but never hears "250".

**`wrong rate`**
- Measure the 5 V again while the buzzer sounds. A dip restarts the sensor at 100 a second. The gate
  repairs it within a few seconds, so a rate that keeps falling back means a weak supply.

**Frames are fine but `dist_cm=0`**
- Nothing in range, or too weak a return. Take off any protective film, point it at a light wall at
  1 m, and check the case is not blocking the lens. A `strength` of 65535 means too much light.

## Record per board

| Board MAC | 3.3 V | 5 V | cal | LUNA frames/s | 1.00 m reads | BUZZ | OLED | BTN | PEERS |
|---|---|---|---|---|---|---|---|---|---|
| | | | | | | | | | |
