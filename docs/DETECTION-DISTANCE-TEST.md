# Detection distance: bench and outdoor checklist

Branch `feature/detect-distance`, app only. No firmware change: the cutoff has been a saved
per-gate setting since f2 (`SET_PARAM 0x0003`). Detection is unchanged: a gate counts as broken
when the TF-Luna reads `0 < distance <= cutoff`. The sensor outputs 0 when signal strength is
below 100, and 0 is ignored.

Range source (Benewake manual): 0.2–8 m at 90% reflectivity, 0.2–2.5 m at 10%. It gives no
sunlight range.

## Setting it
- [ ] Settings → Gates shows a slider for the Start gate and one for the Finish gate once the session is ready, on **a3 gates** (no reflash) and on gate-g2.
- [ ] Both start at the gate's current value (1.0 m on a gate never changed).
- [ ] Moving the start slider changes only the start gate (check the other gate's value is unchanged after reopening Settings).
- [ ] Each slider says "Saved on the gate" only after the value is read back. Do this for the gate the phone is **not** connected to as well.
- [ ] Power-cycle both gates and reconnect: the values are still there.
- [ ] Past 2.5 m the value turns orange and the note reads "Less reliable past 2.5 m, especially with dark clothing or bright sun."
- [ ] With a rep armed (Timer, then Modes), open Settings: the sliders are locked with "Finish or cancel the current rep to change these."
- [ ] Restore defaults from the v2 Lab puts both back to 1.0 m.
- [ ] Old app (store build) with a gate set to 2.5 m: the old app times normally at 2.5 m (it never touches the value).

## Outdoor detection
For each cutoff of **1, 2, 2.5, 3 and 4 m**, set the cutoff, stand a runner at about that
distance minus 0.2 m from the gate, and do:
- [ ] Sun and shade
- [ ] Dark clothing and light clothing
- [ ] At sprint speed through the beam, at least 10 passes each. Record missed passes.

Fill in misses out of 10:

| Cutoff | Sun / dark | Sun / light | Shade / dark | Shade / light |
|---|---|---|---|---|
| 1.0 m | | | | |
| 2.0 m | | | | |
| 2.5 m | | | | |
| 3.0 m | | | | |
| 4.0 m | | | | |

- [ ] **False triggers in the sun** (a break with nobody there): for each one, log the distance and signal strength. **a3 cannot show either**: it prints no sensor readings on serial and discards strength. On an a3 pair, note the time, cutoff, sun angle and lane, and repeat the sun tests later on gate-g2-b1, whose live preview shows both. A strength of 65535 means the sensor is overexposed by sunlight.
- [ ] Something sitting inside the cutoff (a fence, wall or pole behind the lane): note the cutoff at which it starts to block the gate. A gate held "broken" never reports a crossing, so drills don't start.

## Timing unchanged at the default
- [ ] At the default 1.0 m, ball-drop rig, 20 drops: the means agree with the previous build within the ±4–5 ms band (contract §14).
