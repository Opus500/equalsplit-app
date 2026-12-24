# Summary: audit, tests, bring-up and update plan

All six items are done as code or documents, but **nothing has run on a real gate or phone yet.** The
evidence is a PC simulator running the real firmware, and the app's code run against fake gates.
Nothing was merged, no App Store build was made, and `gate-g1`, `feature/detect-distance` and
`feature/gate-v3` are unchanged.

## Read this first
**In the simulator, a3 gets some Timer splits wrong by 10–30 ms.** The gate stops reading its sensor
while it redraws the running clock, and the two gate clocks can drift apart. About 1 split in 5 was
more than 5 ms out. This is separate from the slider, but it can make your ball-drop check look bad.
It is fixed in g2-b3, not in a3. See `QUESTIONS.md`, questions 1 and 3.

## What is where

| Branch | From | Holds |
|---|---|---|
| `fix/detect-distance-audit` | `feature/detect-distance` | App fixes and app tests. Works with a3 gates |
| `fix/gate-v3-audit` | `feature/gate-v3` | The same app fixes, firmware `gate-g2-b3`, the simulator, and every document below |

| Item | Result | Where |
|---|---|---|
| 1. Bug hunt | 11 firmware and 9 app bugs, each with a reproduction. All fixed on the branches; field gates still have the ones marked a3 | `BUG-AUDIT.md` |
| 2. Tests | Timing maths, message parsing, capabilities, gate setup and reconnects, and 26 firmware scenarios | `scripts/verify-timing.mjs`, `verify-session.mjs`, `verify-firmware.mjs` |
| 3. Bring-up | Nine serial commands with pass/fail, and a guide with a "no data" section | `V3-BRING-UP.md` |
| 4. App states | The clear bugs are fixed; seven design changes listed, none built | `APP-STATES.md` |
| 5. Gate updates | Plan only | `OTA-PLAN.md` |
| 6. Decisions | Nine questions, each with my pick | `QUESTIONS.md` |

## What you need to test, in order
1. **Your current plan first:** steps 1–13 on `feature/detect-distance` with an a3 pair. Read question 3
   before the ball drop.
2. **App fixes, a3 pair, `fix/detect-distance-audit`** (about seven checks):
   - Switch the finish gate off after setup. Within about 20 s the app names it. Switch it on and it rejoins.
   - Swap the battery in one gate. It rejoins without you touching the app.
   - Switch the connected gate off mid-rep. The app says the rep was not timed.
   - Switch the connected gate off, tap Cancel while "Reconnecting", switch it on. It stays disconnected.
   - Tap Connect with Bluetooth off, then with both gates off. Each gives a reason.
   - Leave a rest rep running in Modes, then time someone on the Timer. Only the Timer run is saved.
   - Time ordinary runs in every mode. Nothing else has changed.
3. **New v3 boards:** `V3-BRING-UP.md`, once per board.
4. **gate-g2-b3 bench test:** `GATE-V3-TEST.md`, starting with section 6b, which covers these fixes.

## What I need you to decide
Questions 1 to 3 in `QUESTIONS.md` come first: a small field build to fix a3's timing, when the app
fixes join your branch, and how to run the ball drop. The rest can wait.

## Not done
- No real-hardware check of anything, including the battery calibration and buzzer.
- The app screens were not looked at on a phone or simulator after these changes.
- A few bugs were found and left alone because they need a decision or a larger change. They are at
  the end of `BUG-AUDIT.md`.
- The mix of one a3 gate with one g2 gate was read, not simulated.
- `verify-firmware` needs a C++ compiler on your PC (`pip install ziglang`). Without one it says NOT RUN.
- These documents are only on `fix/gate-v3-audit`.
