# Summary

**Nothing here has run on a real gate or phone.** The evidence is a PC simulator that runs the real gate
code, and the app's code run against fake gates. Nothing was merged and no App Store build was made. The
field build a3, `feature/detect-distance` and `feature/gate-v3` are unchanged.

## Read this first
1. **a3's timing fault still stands after I tried to disprove it, but it depends on the display.** With a
   display on the finish gate, 23–37% of simulated Timer splits are more than 5 ms out, nearly always too
   long. With no display, under 1%. The July ball-drop pass used a setup where it would not show.
   `TIMING-CHECK.md` says what is proven and what is assumed.
2. **`gate-g1-a4` fixes it in the simulator** (under 1% in every setup). It is a3 plus seven fixes, with no
   new features. It has not been flashed. Label the gates: the app cannot tell a4 from a3.
3. **`BALL-DROP.md` settles it on real gates.** One page, four builds, 20 drops each.
4. **On a3, keep spare gates off, or on another set number, while you test.** Switching on a third gate on the
   same set can throw the clocks out by up to 30 s for up to 10 s. This is new since the last summary.

## What is where

| Branch | From | Holds |
|---|---|---|
| `fix/gate-g1-a4` | `feature/video-stage3` | Firmware `gate-g1-a4`, the simulator, and `GATE-G1-A4.md`. No app changes |
| `fix/detect-distance-audit` | `feature/detect-distance` | App fixes and app tests. Works with a3 and a4 |
| `fix/gate-v3-audit` | `feature/gate-v3` | The same app fixes, firmware `gate-g2-b12-review`, the simulator, and every other document |
| `feature/ui-cleanup-mode2` | `fix/gate-v3-audit` | Screen cleanup, Mode 2 from the phone, Quick start, firmware `gate-g2-b15-starts`. See `MODE2-PLAN.md` |
| `feature/v3-more-sets` | `fix/gate-v3-audit` | That, plus set numbers 1 to 8: firmware `gate-g2-b13-sets8`. Not needed for one to three pairs. See `MORE-SETS.md` |
| `feature/gate-ota` | both of the above | **The build for the 60 boards:** firmware `gate-g2-b16-update`, b15 plus 8 sets plus the gate's half of updates from the phone. See `GATE-UPDATE-TEST.md` and `SIGNING-KEY.md` |

## This round

| Item | Result | Where |
|---|---|---|
| 1. a4 | Built. All 24 simulated scenarios pass; a3 fails 11 of them. Compiles at 91% of the app space, about the same as a3 | `GATE-G1-A4.md` |
| 2. Disprove the finding | Could not. "1 in 5" was too simple and is now given per setup | `TIMING-CHECK.md` |
| 3. Ball-drop sheet | One page, with what each result means | `BALL-DROP.md` |
| 4. Review of my own fixes | Ten faults of mine, all fixed with tests. The worst could have saved a nonsense time after a battery swap | `BUG-AUDIT.md`, "Faults in my own fixes" |
| 5. This summary | | |

From the last round: `V3-BRING-UP.md`, `APP-STATES.md`, `OTA-PLAN.md` and `GATE-V3-TEST.md`. The bring-up guide's
5 V limit is now 5.2 V, the sensor's maximum.

## What you need to test, in order
1. **Steps 1–13 on `feature/detect-distance`, a3 pair.** Keep spare gates off.
2. **The ball-drop sheet, which is step 16.** Columns A and B judge the slider (question 3). C and D, displays
   unplugged and then a4, are best done in the same session. You can do it before or after the merge.
3. **After you say 1–13 pass: the app fixes, `fix/detect-distance-audit`:**
   - Switch the finish gate off after setup. Within about 20 s the app names it. Switch it on and it rejoins.
   - Do that again, but tap Retry while the gate is off. It still rejoins.
   - Swap the battery in each gate in turn. It rejoins by itself. If it is the gate that keeps time, runs
     are not saved for about 10 s; that is deliberate.
   - Switch the connected gate off mid-rep. The app says the rep was not timed.
   - Switch the connected gate off, tap Cancel while "Reconnecting", switch it on. It stays disconnected.
   - Double-tap Connect. It connects once and stays connected.
   - Tap Connect with Bluetooth off, then with both gates off. Each gives a reason.
   - Leave a rest rep running in Modes, then time someone on the Timer. Only the Timer run is saved.
   - Time ordinary runs in every mode. Nothing else has changed.
4. **The rest of steps 14–17** (outdoors, blocked gate, old app), before any App Store build.
5. **New v3 boards:** `V3-BRING-UP.md`, once per board.
6. **gate-g2-b12-review bench test:** `GATE-V3-TEST.md`, starting with section 6b, then the b5 lines in section 5.

## Since then: gate-g2-b5 to b12
Nothing is timed on a slow sensor any more. The app refuses to arm, says which gate, and offers Try again. B1 shows
STARTING until both gates are at full speed. b6 plays every buzzer tone at 2000 Hz. b7 makes the power-on and armed beeps quiet, adds a loud "go" when button 2 is released, and moves the finish beep to a second after the finish, on the finish gate for app runs. b8 plays the finish beep on both gates, makes everything quiet except the go beeps and "set", and lets the app set the pitch, length and number of every beep. b9 moves the batteries clear of the run list on the display. b10 sets the battery percentage from a real run-down. b11 warns below 3.70 V. b12 fixes two faults in button runs. Flash b12 on both gates, with the app from the same branch. For a batch of boards use `BOARD-CHECKLIST.md`; coaches get `COACH-GUIDE.pdf`. Details: "Weak spots" in
`BUG-AUDIT.md`.

## What I need you to decide
Questions 1 and 3 in `QUESTIONS.md`: when a4 goes on field gates, and how to judge the ball drop. Question 10 is
new. The rest can wait.

## Not done
- No real-hardware check of anything, including the sensor's real speed (never measured on any gate), battery
  calibration and buzzer.
- The app screens were not looked at on a phone or simulator after these changes.
- I could not test the phone's Bluetooth library itself. The connect fixes are tested against a stand-in.
- Known and left alone, because each needs a decision or a bigger change: the list at the end of `BUG-AUDIT.md`.
- `verify-firmware` needs a C++ compiler on your PC (`pip install ziglang`). Without one it says NOT RUN.
- These documents are only on `fix/gate-v3-audit`, except `GATE-G1-A4.md`, which is only on `fix/gate-g1-a4`.
