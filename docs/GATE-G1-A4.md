# gate-g1-a4: what changed from a3

a4 is a3 plus seven fixes. It adds no messages, settings, buttons or screens. The app cannot tell a4
from a3: both report version 3, so **label the gates.** The serial boot line reads
`[boot] EqualSplit gate-g1-a4 ...`.

**Not flashed to any gate yet.** The evidence is a PC simulator that runs the real `.ino` files. Run
the ball-drop sheet (`BALL-DROP.md`, on `fix/gate-v3-audit`) before it goes on a field unit.

## The seven changes
Each is its own commit, so any one can be dropped.

| # | Change | Why | In the simulator |
|---|---|---|---|
| 1 | The display is sent in 16 pieces, and the sensor is read between them | a3 sent it in one block of at least 27 ms. A crossing during a redraw was stamped when the redraw ended | Splits more than 5 ms out with a display on the finish gate: a3 23–37%, depending on the setup; a4 under 1% |
| 2 | Every 10 s, the gate keeps the best clock reading of the last 10 s | a3 threw its best reading away and took the next one, however delayed | Worst clock error: a3 13 ms, a4 0.5 ms |
| 3 | A gate follows its partner at once when the partner's clock restarts | After a battery swap, a3 kept using the old clock while calling itself synced | Time on the old clock: a3 up to 4 s, a4 under 1 s |
| 4 | Clock readings are accepted only from the gate that keeps time | A third gate on the same set believes, for its first few seconds, that it keeps time. a3 could follow it, and change 3 alone would do so more often | Switched on at 40 different moments: a3 13 times wrong, by up to 30 s for up to 10 s; a4 never out by more than 0.5 ms |
| 5 | A message arriving between two clock reads no longer looks 49 days old | The partner seemed to vanish, and a gate armed with B1 disarmed itself | 2 minutes armed with a busy partner: a3 dropped 4 times, a4 never |
| 6 | Phone commands wait in a queue of 11 | a3 held one. A second command arriving during a redraw replaced the first | Four commands sent together: a3 lost the first, a4 ran them all |
| 7 | If the sensor drops below 200 readings a second for two seconds, it is told to go back to 250 | The sensor restarts at 100 a second after a power dip. a3 set the speed once, at boot | Sensor reset to 100: a3 stayed there, a4 fixed it within 4 s |

Change 7 adds two serial lines: `[luna] 250 frames/s` once after boot, and `[luna] only N frames/s,
setting 250 Hz again`. The first shows the speed the sensor really runs at, which has never been measured.

## What did not change
- The detection rule, the detection distance and its limits, and the debounce time.
- Every message type and length, the app connection, and the gate name.
- Saved settings. a4 reads a3's saved distance and set number, and writes nothing at start-up.
- What the display shows, and what the buttons do.

## Mixed pairs
An a3 gate and an a4 gate work together, but the a3 gate keeps its own faults. In the simulator, a4
at the start and a3 with a display at the finish still had 9 of 40 splits more than 5 ms out.
Clock sync, B1 runs and phone messages worked in both directions.
**Flash both gates of a pair.**

## What could still go wrong
- The 16 pieces assume the display's driver library behaves on the gate as it does on the PC. Look for
  a torn or half-drawn screen.
- If the sensor cannot run at 250, a4 asks again every 5 s and prints it. That should not disturb timing,
  but it is untested on a real sensor.
- Retiring the gate that keeps time and pairing its old partner with another gate leaves them unsynced,
  on a3 and a4 alike. Restart both gates after changing a pair.

It compiles for the ESP32 at 1,203,584 bytes, 91% of the default app space.

## Flashing
1. Open `firmware/gate-g1/gate-g1.ino` from branch `fix/gate-g1-a4`.
2. Tools > Partition Scheme: the one you use for a3. Tools > Erase All Flash Before Sketch Upload: **Disabled**.
3. Flash both gates. Check the boot line on each, then the `[luna] ... frames/s` line.
4. To go back, flash a3 the same way. Saved settings survive in both directions.

## Checks
`node scripts/verify-firmware.mjs firmware/gate-g1/gate-g1.ino` runs 24 scenarios, of which a3 fails 11 (it needs a C++
compiler: `pip install ziglang`). a4 passes all of them. Undoing any one of the seven changes makes
at least one scenario fail. `node scripts/sim-splits.mjs` measures split errors over every setup.
