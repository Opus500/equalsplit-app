# Confusing and broken states in the app

Reviewed: one gate missing, disconnect mid-rep, weak signal, low battery, blocked gate. This was a
code review with tests against fake gates; I have not seen these screens on a phone.

## Fixed (details in `BUG-AUDIT.md`)

| State | Before | Now |
|---|---|---|
| One gate missing | Could still say "Both gates ready" | Names the gate that stopped, and rejoins it when it returns |
| Disconnect mid-rep | Clock froze on a number that looked like a result | "The phone lost the gate during that rep, so it was not timed." |
| Setup fails or stalls | Start buttons worked and recorded nothing | Disabled, with the reason and Retry |
| Cannot connect | Silent | Bluetooth off, not allowed, no gates found, or no answer |

## Design changes for you to choose
Listed in the order I would do them. None is built.

1. **Weak signal.** Nothing warns you before a gate drops out. Suggest one line under the gate
   header, "Weak signal from the finish gate", when it misses about half its check-ins over 20 s.
   No signal bars, because the phone only hears one gate directly.
2. **Dead sensor.** A gate with an unplugged sensor looks healthy and never triggers. The gate knows
   and could report it: "The finish gate's sensor is not working." Needs a small firmware addition,
   v3 firmware only.
3. **Blocked gate while lining up.** After 3 s in the start beam, the athlete's own body triggers
   "Something is in front of the start gate". Suggest hiding it for the start gate while a rep is armed.
4. **Low battery.** It is one small orange word under the header. Suggest a line that says what to do
   ("Finish gate battery is low. Change it soon") and a check when a rep is armed below 10%.
5. **Gate numbers against names.** The battery line says "Gate 1" and "Gate 2" while everything else
   says start and finish. Suggest "Start 82% · Finish 64%".
6. **Disconnect mid-rep.** The rep is lost even if the athlete finishes. Keeping it is possible but
   is a timing change; see `QUESTIONS.md`, question 5.
7. **Retry wording.** "Retry" reruns setup, but does not say so. Suggest "Set up again".
