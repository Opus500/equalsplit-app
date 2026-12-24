# Decisions for Louis

My pick is first in each. Questions 1 to 3 affect what you are about to test.

**1. a3 can time some Timer runs 10–30 ms wrong (bugs F1 and F2). What should field gates get?**
This is from the simulator, not a real gate.
- **A. A small new field build, `gate-g1-a4`:** only the clock, display, B1 and lost-command fixes. Least new code to trust. One USB flash per gate.
- B. Wait and move field gates to g2 after its bench test. One flash instead of two, but they stay as they are until then.
- C. Leave a3 alone.

**2. When do the app fixes join `feature/detect-distance`?**
- **A. After you say 1–13 pass:** merge detect-distance into stage3, then the fix branch, then recheck the fixes. What you are testing stays put.
- B. Test the fix branch now instead. It contains everything in detect-distance, so you would test once.

**3. The ball-drop check may fail on a3 because of question 1, not because of the slider.**
The simulator puts roughly 1 a3 Timer split in 5 more than 5 ms out, with or without the slider.
- **A. Run the 20 drops on the build before the slider too, and compare.** The same scatter on both is a pass for the slider.
- B. Unplug the displays and restart the gates first. A gate with no display never redraws, so the scatter should go. This also tests whether F1 and F2 are real.

**4. Start signal: an athlete leaves before "go".** Today it is ignored and the total looks fast.
- **A. Call a false start:** stop, error beep, nothing saved.
- B. Time it, but mark it as a false start.
- C. Leave it.

**5. A crossing made while the phone is disconnected is lost.**
- **A. Leave it for now.** The app now says the rep was not timed.
- B. Gates keep recent crossings and send them after a reconnect. Rescues the rep, but needs firmware and careful rules about old crossings.

**6. "Go" still sounds if the phone disconnects during the wait.**
- **A. Cancel it.** The gate gives the error beep.
- B. Let it sound. The run is not recorded.

**7. A crossing is stamped when the gate reads the sensor, on average 2 ms late, on both gates alike.**
- **A. Leave it.** It mostly cancels out in a split.
- B. Correct for it. Slightly tighter, but it touches the timing path and needs the full ball-drop test again.

**8. Gate updates from the app (`OTA-PLAN.md`).**
- Build it? **A. Yes, after the gate-v3 bench test,** in the same USB flash that moves field gates to g2. B. Not now.
- Who holds the signing key? **A. You, with two backups.** B. A build service.
- Gates with no battery reading: **A. ask the coach to confirm they are charged.** B. Do not allow updates.

**9. Which design changes in `APP-STATES.md`?** My pick is the first three: weak signal, dead sensor, and
not showing "blocked" while an athlete lines up.
