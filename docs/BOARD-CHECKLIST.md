# v3 board checklist, for a batch

Print this page. The full explanations and the fault finding are in `V3-BRING-UP.md`. **Do the first 3 boards with that
guide instead,** because none of this has been run on a real board yet.

## A. Once, before the batch

1. **Bench partner.** One v3 gate that already passed everything, on this firmware and Set 1. It stays on. Only **one**
   other gate may be on at a time, because a third gate on the same set disturbs the clocks.
2. **Wall mark.** A light wall, with a line on the bench 1.00 m from it for the front of the sensor.
3. **Known-good parts.** One supply board and cell, sensor, cable and display that you know work. If a board
   fails, swap these in first. That tells you whether the board or the part is bad.
4. **The signing key.** `SIGNING-KEY.md` is done, and both backups have passed their check. `GATE-UPDATE-TEST.md` has passed
   on a bench gate. Without these, do not flash the batch: a board with no key, or the wrong one, needs a cable for
   every later fix.
5. **Compile once.** In PowerShell, in the project folder on branch `feature/gate-ota`:

   ```powershell
   $cli = "$env:LOCALAPPDATA\Programs\Arduino IDE\resources\app\lib\backend\resources\arduino-cli.exe"
   $fqbn = "esp32:esp32:esp32:PartitionScheme=min_spiffs"
   & $cli compile --fqbn $fqbn --build-path C:\dev\g2-b16 firmware\gate-g2
   & $cli board list
   ```

   The last line shows the adapter's COM port. Uploading from here skips the compile for every board. It uses Minimal
   SPIFFS and does not erase the saved settings. (The Arduino IDE also works: Minimal SPIFFS, Erase All Flash **Disabled**.)
6. **Serial Monitor:** 115200, line ending **Newline**. Close it before each upload, because only one program can use the port.

## B. Each board

Work through steps 1 and 2 for a tray of boards first, then do 3 to 9 one board at a time. **Stop at the first fail,** put
the board in the reject tray with the step number on a sticker, and take the next one.

| # | Do | Pass |
|---|---|---|
| 1 | **No power, meter on ohms.** Battery1 pin 2 to 3, then PROG1 pin 2 to 1. Look at C4's stripe | Neither is a short (over about 100 Ω). Stripe on the GND side |
| 2 | **Check the display module's pins** and the sensor cable | GND, VCC, SCL, SDA. Cable pin 1 to pin 1 |
| 3 | **Power on, sensor and display unplugged.** Measure Battery1 pin 2, then PROG1 pin 2, both to GND. Touch U2 | 4.75–5.2 V, then 3.20–3.40 V. U2 not hot |
| 4 | Power off. Fit sensor, display, buzzer. Connect the adapter (GND to pin 1, its RX to pin 3, its TX to pin 4, **pin 2 empty**). Power on | |
| 5 | **Flash.** Hold Boot, tap Reset, let go of Boot, then run the upload line below. Tap Reset after | The upload ends without an error |
| 6 | Open the Serial Monitor. Send `HWREV 3` | It restarts: `gate-g2-b16-update`, `hw rev 3 (NVS)`, one quiet beep |
| 7 | **Calibrate.** Measure the cell, Battery1 pin 1 to 3. Send `BATTCAL` and that number in millivolts, for example `BATTCAL 3987` | `PASS` |
| 8 | Wait 10 s, then send `TEST` | `TEST: ALL PASS` |
| 8b | Send `UPDATE?` | `PASS`, and `key=` is the number on your key card |
| 9 | Send `BUZZ`, then `OLED`, then `BTN` (press each button once) | Three clean beeps. No dark lines or dots. `BTN PASS` |
| 10 | Sensor on the 1.00 m line. Send `WATCH`. Put a hand in at half a metre, then take it away | `dist_cm` 90–110 and steady. `BROKEN`, then `clear` |
| 11 | Press button 1 to put it back to the ready screen if it armed. Turn the gate off and on | The version line again, still `hw rev 3` |
| 12 | Write the record line and put a label on the board. Turn it off | |

Upload line for step 5, with your COM port:

```powershell
& $cli upload --fqbn $fqbn --input-dir C:\dev\g2-b16 -p COM5
```

If the upload stops part way, repeat step 5 with `UploadSpeed=115200` added: `--fqbn "$fqbn,UploadSpeed=115200"`.

**Do these extra checks on the first 3 boards and then on 1 in 10:** the sensor at 2.50 m (`dist_cm` 240–260), and
`BATT` with the cell at a clearly different charge (`cell_mv` within 40 of the meter).

## C. Each finished pair, in its cases

1. **All other gates off.** Turn on both gates and wait for the ready screen on both.
2. The display shows `THIS` and `OTHER`, each with a battery and a percentage.
3. Button 1, then walk through both beams: a time on both displays and two quiet beeps on both gates.
4. Hold and release button 2, walk through both beams: a loud beep on release, then the same finish.
5. In the app, tap Choose set and pick it: a green dot and two battery levels (Start and Finish) at the top. Time one run on the Timer.
6. Label both gates as a pair. New boards are on **Set 1** (question 12 in `QUESTIONS.md`).

## D. If it fails

| What you see | Look at |
|---|---|
| The upload cannot connect | Boot not held while Reset was tapped; RX and TX swapped; Serial Monitor still open |
| No answer to commands | Line ending is not Newline; or `BUSY`, because a run is armed (press button 1) |
| `BATTCAL FAIL` | R5 or R6, or the meter. Do not force it: more than 10% off means a wrong part |
| `TEST` fails on `PEERS` only | Wait 10 s and try again. Is the bench partner on, and on Set 1? Is a third gate on? |
| `TEST` fails on `LUNA` | Send `LUNA` and match its line in `V3-BRING-UP.md` |
| No beep, or a rough one | Buzzer wires, Q1, D1 |
| `BTN` never passes | The button that is still missing, and its solder joints |

## Record

| Board no. | MAC (last 4) | 5 V | 3.3 V | `cal` | 1.00 m reads | Steps 1–11 pass | Pair no. | Date |
|---|---|---|---|---|---|---|---|---|
| | | | | | | | | |

The MAC is in the boot lines (`[boot] MAC`) and on the `PEERS` line. `cal` is on the `BATTCAL` line.
