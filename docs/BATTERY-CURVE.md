# Battery percent curve

Since build `gate-g2-b10-battcurve`. The table is in `battPercentFromMv()` in `firmware/gate-g2/gate-g2.ino`.

![Old and new curve against an even fall](battery-curve-b10.png)

| mV | Old % | New % |
|---|---|---|
| 3300 | 0 | 0 |
| 3320 | 1 | 2 |
| 3400 | 5 | 3 |
| 3500 | 15 | 4 |
| 3600 | 28 | 6 |
| 3700 | 45 | 8 |
| 3750 | 51 | 11 |
| 3800 | 58 | 19 |
| 3850 | 64 | 29 |
| 3900 | 70 | 45 |
| 3950 | 75 | 58 |
| 4000 | 80 | 75 |
| 4050 | 85 | 100 |
| 4200 | 100 | 100 |

How it was made: two v3 gates ran from a full charge until they died, in 257 and 249 minutes. The percent
each one showed was turned back into millivolts with the old table. The load was taken as constant, so true
percent is time left / total time. Each gate was fitted on its own and the two were averaged. 4050 mV was then
set to 100, because a full charge reads about 4.08 V on a meter.

Data, as minute:gate 1,gate 2, in percent on the old curve:

    0:89,91  4:87,87  7:87,87  10:85,87  18:85,85  27:83,85  41:83,83  53:81,81  59:81,81  68:79,79
    77:79,79  103:77,75  106:75,75  120:73,73  128:71,71  164:67,67  185:63,63  192:61,61  216:55,55
    226:53,49  227:53,47  237:47,19  238:43,15  242:31,1  243:29,1  244:27,1  245:23,1  247:19,1
    249:9,dead  250:3  251:1  256:0  257:dead

Limits: one run on two gates. Another cell, an older cell, the cold, or a heavier load will move it. The old
table could not show anything below 3300 mV, so neither can this fit.

From build `gate-g2-b11-lowbatt` the low battery warning comes on below 3.70 V (about 8%) and clears at 3.80 V
(about 19%). In this data that is about 20 minutes before each gate died. It was 3.50 V before, which gave about
9 minutes on gate 1 and 7 to 11 on gate 2.
