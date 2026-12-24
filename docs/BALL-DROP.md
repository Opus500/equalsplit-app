# Ball-drop sheet

**Question:** does the running clock on the display make a3 stamp some finishes late, and does a4 fix it?

**Set-up.** Same rig, same height, same ball, all in one session. A display on the **finish** gate, or on both.
Timer screen, phone connected. Read each split in **thousandths** from History. Each build changes one thing.

| | Build | Gates | App | Displays |
|---|---|---|---|---|
| **A** | Old | a3 | `ea835b1` (stage3 before the slider) | On |
| **B** | Slider | a3 | `f3161f7` (detect-distance), slider at 1.0 m | On |
| **C** | Unplugged | a3 | as B | Power off, unplug **both**, power on |
| **D** | a4 | a4 on **both** gates | as B | On |

Displays on: ☐ start ☐ finish  Gate that keeps time (lower MAC): ☐ start ☐ finish  Date: ____________

| Drop | A | B | C | D | | Drop | A | B | C | D |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | | | | | | 11 | | | | |
| 2 | | | | | | 12 | | | | |
| 3 | | | | | | 13 | | | | |
| 4 | | | | | | 14 | | | | |
| 5 | | | | | | 15 | | | | |
| 6 | | | | | | 16 | | | | |
| 7 | | | | | | 17 | | | | |
| 8 | | | | | | 18 | | | | |
| 9 | | | | | | 19 | | | | |
| 10 | | | | | | 20 | | | | |

**Work out.** Middle = sort the 20 and take the 10th. Late = more than 0.008 s above the middle.

| | A | B | C | D | Simulator expects |
|---|---|---|---|---|---|
| Middle value | | | | | A and B within 0.005 of each other; C and D within 0.003 |
| Number late | | | | | A, B: 1 to 8. C, D: 0 |
| Longest minus shortest | | | | | A, B: 0.014 to 0.040. C, D: under 0.008 |

| Result | What it means | Do next |
|---|---|---|
| A and B have late drops, C and D have none | The finding is right and a4 fixes it | a4 is ready for a field trial |
| No late drops anywhere | The finding is wrong for these gates | Check the finish display showed a running clock. If so, a4 is not needed for this |
| Late in A, B and D, none in C | The display is the cause, but a4 does not fix it | Do not use a4 |
| C spreads 0.012 or more, early and late alike | The sensor is probably at 100 readings a second, not 250 | Read a4's `[luna] ... frames/s` line on serial |
| B like A: middle within 0.005, similar number late | The slider did not change timing | **This is the pass for the slider,** late drops or not |
| B's middle more than 0.005 from A's | Chance, a moved rig, or the slider | Repeat A and B. If it stays, do not merge the slider |
| D's middle more than 0.003 from C's | a4 shifts timing, or the rig moved | Repeat C and D. If it stays, do not use a4 |
