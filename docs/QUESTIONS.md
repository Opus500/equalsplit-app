# Decisions for Louis

My pick is first in each. Questions 1 and 3 come first; question 2 is answered.

**1. `gate-g1-a4` is built. When does it go on field gates?**
- **A. After the ball-drop sheet (`BALL-DROP.md`) shows it helps:** then one field pair for a few sessions, then the rest.
- B. Straight onto one field pair, and do the ball drop later.
- C. Only as a bench comparison. Field gates stay on a3 until they move to g2.

**2. Answered: the app fixes wait until you say 1–13 pass.** Then: merge detect-distance into stage3, merge
`fix/detect-distance-audit`, and do the app checks in `SUMMARY.md`.

**3. Step 16, the ball drop, may look bad on a3 because of its display, not the slider.** How should it be judged?
- **A. Use columns A and B of `BALL-DROP.md`.** Late drops on both the old and slider builds, with middle values within 0.005 s, is a pass for the slider.
- B. Keep the written rule (averages within 4–5 ms). A few late drops can move an average by that much, so a good slider could fail.

**4. Start signal: an athlete leaves before "go".** ANSWERED: B, with the rules in `MODE2-PLAN.md`. Built in b14 and the app.
- **A. Call a false start:** stop, error beep, nothing saved.
- B. Time it, but mark it as a false start.
- C. Leave it.

**5. A crossing made while the phone is disconnected is lost.**
- **A. Leave it for now.** The app now says the rep was not timed.
- B. Gates keep recent crossings and send them after a reconnect. Rescues the rep, but needs firmware and careful rules about old crossings.

**6. "Go" still sounds if the phone disconnects during the wait.** ANSWERED: A, without the error beep. Built in b14, except when an a3 gate holds the phone.
- **A. Cancel it.** The gate gives the error beep.
- B. Let it sound. The run is not recorded.

**7. A crossing is stamped when the gate reads the sensor, on average 3 ms late, on both gates alike.**
- **A. Leave it.** It mostly cancels out in a split.
- B. Correct for it. Slightly tighter, but it touches the timing path and needs the full ball-drop test again.

**8. Gate updates from the app (`OTA-PLAN.md`).** Decided: build it, you hold the key, and a gate with no battery reading asks
the coach to confirm. The gate's half is built (`gate-g2-b16-update`); the app's half is not.
- Build it? **A. Yes, after the gate-v3 bench test,** in the same USB flash that moves field gates to g2. B. Not now.
- Who holds the signing key? **A. You, with two backups.** B. A build service.
- Gates with no battery reading: **A. ask the coach to confirm they are charged.** B. Do not allow updates.

**9. Which design changes in `APP-STATES.md`?** My pick is the first three: weak signal, dead sensor, and
not showing "blocked" while an athlete lines up.

**10. If the gate that keeps time is swapped for another gate, the pair never syncs until both are restarted.** This is on every build.
- **A. Leave it, and tell coaches to restart both gates after changing a pair.** The app shows "still syncing their clocks".
- B. Let the pair choose a new time-keeper after 30 s of silence. It changes the clock rules, so it needs the full timing tests again.

**11. What protects the cell on a v3 gate?** The board's parts list has no charger and no protection chip, and the
firmware does not switch off on a low cell. So it all depends on the supply board and the cell.
- **A. Before building 60, send the part number or a photo of the supply board and the cell.** Confirm it has over-charge, over-discharge and short-circuit protection, and which charger to use. `COACH-GUIDE.html` has a blank for the charger.
- B. Use cells with their own protection circuit as well.

**12. How are set numbers given out across about 30 pairs?** Two pairs on the same set number within radio range disturb each other.
- **A. Ship every pair on Set 1, and change the second and third pair only for a coach who buys more than one.**
- B. Number pairs 1, 2, 3, 1, 2, 3 in the factory. The coach must then pick the right set, and holding button 1 at power-on puts it back to 1.
