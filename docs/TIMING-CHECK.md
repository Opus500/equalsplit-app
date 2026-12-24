# Does a3 really mistime Timer runs?

I tried to disprove it and could not. But **"1 split in 5" was too simple. It depends on which gate has
a display:**

| a3, more than 5 ms out | Simulated | If true, you would see |
|---|---|---|
| Timer, display on the finish gate (or both gates) | 23–37% of splits | Mostly 8–30 ms too long, almost never short |
| Timer, display on the start gate only, start gate keeps time | about 6% | Up to 17 ms too long |
| Timer, display on the start gate only, finish gate keeps time | under 1% | Nothing |
| No display on either gate | under 1% | Nothing |
| B1 run, B1 pressed on the start gate | up to 4% | Little |
| B1 run, B1 pressed on the finish gate | 29% | As the first row |
| **a4, any of the above** | **under 1%** | Nothing |

"Keeps time" means the gate with the lower MAC address. Modes drills do not turn on the running clock,
so they are not affected. Each figure is 400 splits over ten random mixes of the unknowns below.

**No real gate has shown this yet.** `BALL-DROP.md` is the test that settles it.

## Proven
From the firmware's own code, the real display library, or a datasheet.

| Fact | Source |
|---|---|
| One redraw puts 1,184 bytes on the display bus. At 400 kHz that takes **at least 27 ms** | Counted by running the real U8g2 2.35.30 code. The library sets 400 kHz itself, and [the SH1106 datasheet](https://ssd1306.readthedocs.io) allows no more |
| Nothing else runs during a redraw, including reading the sensor | `sendBuffer()` in `loop()` |
| The Timer makes every gate with a display redraw about ten times a second during a run | `RUN_HINT` in the app, `saRender()` in the gate |
| Sensor readings are kept during a redraw, not lost, but are stamped when they are read | The serial buffer holds 256 bytes; a redraw needs about 61. `micros()` is called at the read |
| Every 10 s a3 drops its best clock reading and takes the next, even one delayed by up to 50 ms | `v2ServiceTimeSync()`, `v2ApplyPong()` |
| Clock drift is **not** the cause. At ±10 ppm, two gates drift 0.2 ms in 10 s | [ESP32-WROOM-32E datasheet](https://www.espressif.com/sites/default/files/documentation/esp32-wroom-32e_esp32-wroom-32ue_datasheet_en.pdf) |

The first four are enough without the simulator. The gate is redrawing for at least 27 of every 101 ms,
so about 1 finish in 5 must be stamped more than 5 ms late.

## Assumed
Nobody has measured these on a gate. I varied each over a wide range, then set most of them to an
extreme one at a time.

| Assumption | Range tried | Does it matter? |
|---|---|---|
| Extra time per display transfer, and drawing the picture in memory | 5–150 µs, 0.2–3 ms | Slower makes it worse. At zero, 22% of splits are still out |
| Radio and Bluetooth send time | 20–300 µs | No |
| Length of a normal loop | 5 µs–1 ms | No |
| Late or lost radio messages | Up to 20% late by 20 ms, 10% lost | Only for the start-only display |
| Gate clocks | Up to 100 ppm out | No |
| **The sensor runs at 250 readings a second** | Also tried 100 | **Yes.** The gates ask for 250 and never check. At 100, about 1 split in 4 is over 5 ms out even with no display |

The [sensor manual](https://files.waveshare.com/upload/a/ac/SJ-PM-TF-Luna_A05_Product_Manual.pdf) says it
starts at 100 a second and forgets 250 at power-off.

## Evidence against it
The contract records a ball-drop pass at ±4–5 ms on real gates in July (§18). That pair had **one display,
on gate 1, and gate 2 kept time.** If gate 1 was the start, the simulator also predicts a pass there: it is
one of the setups where the fault does not show. The later pairs have displays on both gates, which is
the worst case, and their ball-drop box in `SETS-G1.md` is still empty.

So the July pass neither proves nor disproves it. The record does not say which gate the ball crossed first.

## What I got wrong
- I gave one figure for all setups. It ranges from under 1% to over a third.
- I had tested only pairs where the start gate keeps time.
- The simulator handed over sensor readings 0.9 ms too early and gave the sensor a perfect clock. Fixed;
  the finding did not change.
- `BUG-AUDIT.md` said a crossing is stamped 2 ms after the beam breaks on average. It is 3 ms (5 ms at
  worst). Both gates are alike, so it cancels out in a split.

## What would disprove it
On a3 with a display on the finish gate, 40 drops with none more than 8 ms over the middle value. In the
simulator, 95% of 20-drop sets had at least two.

## Not covered
Real radio interference, Bluetooth and the gate radio sharing one aerial, the shape and speed of the
ball, and the sensor's own averaging. These would add scatter to every build, with or without displays.

To repeat it: `node scripts/sim-splits.mjs --draws 10 <sketch.ino>`, and add `--standalone` for B1 runs.
