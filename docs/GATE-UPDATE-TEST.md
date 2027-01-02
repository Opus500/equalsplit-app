# Gate updates: bench test

Do this on **one bench gate** before flashing the 60 boards. It proves the gate's half of updating from the phone.
The app's half does not exist yet, so a tool on the computer plays the phone.

Passed so far without hardware: the whole protocol in the PC simulator, and the same update code on Espressif's ESP32
emulator with the real bootloader and real signatures. **Not tested: Bluetooth, and a real gate.** That is this page.

## 0. Get ready
- [ ] `SIGNING-KEY.md` is done, steps 1 to 5.
- [ ] A computer with Bluetooth. Once: `pip install bleak`
- [ ] The bench gate has a cell above half, and its serial adapter is connected.
- [ ] The other gate is **off**, until section 5. No phone is connected.

Build and sign, in PowerShell in the project folder on branch `feature/gate-ota`:

```powershell
$cli = "$env:LOCALAPPDATA\Programs\Arduino IDE\resources\app\lib\backend\resources\arduino-cli.exe"
$fqbn = "esp32:esp32:esp32:PartitionScheme=min_spiffs"
& $cli compile --fqbn $fqbn --build-path C:\dev\g2-b16 firmware\gate-g2
node scripts/gate-sign.mjs C:\dev\g2-b16\gate-g2.ino.bin C:\dev\b16.eqfw
1..4 | ForEach-Object {
  & $cli compile --fqbn $fqbn --build-path "C:\dev\g2-bad$_" --build-property "compiler.cpp.extra_flags=-DEQ_BAD_VERSION=$_" firmware\gate-g2
  node scripts/gate-sign.mjs "C:\dev\g2-bad$_\gate-g2.ino.bin" "C:\dev\bad$_.eqfw"
}
```

The four `bad` files are broken on purpose. **Never put one on a gate by cable, and delete them when you are done.**

Flash b16 by cable as in `BOARD-CHECKLIST.md`, step 5.

- [ ] Serial `UPDATE?`: `running=app0`, `PASS`, and the key number on your key card.
- [ ] Set the detection distance to something unusual, such as 1.7 m, and beeps to a changed sound. They must
      survive everything below.

In the rest, `update` means `python firmware\tools\gate_update.py update`.

## 1. One update
- [ ] `update C:\dev\b16.eqfw`. The display says UPDATING and a percentage, then CHECKING for 30 s, then the normal
      screen. The tool ends with `PASS: 1 of 1`.
- [ ] Write down the KB/s and the seconds: ______. This decides what coaches are told.
- [ ] `UPDATE?` now says `running=app1`, and the distance and the sound are kept.

## 2. Fifty in a row
- [ ] `update C:\dev\b16.eqfw --times 50` ends with `PASS: 50 of 50`. Keep the gate on power.

### If it says "No gate found"
The first run of fifty stopped like this at update 4. That update was installed, but both sides were then restarted, so
which one was stuck is **not known**. The tool now looks by itself and says which side it points to. Then, in this order,
and **restarting one thing at a time**:
1. Restart nothing. Keep what the tool printed.
2. Look for `EqualSplit-Gate` with a Bluetooth scanner app on a phone. Do not connect. Listed: the gate is fine, and the
   computer is stuck. Not listed: the gate is silent, or still holds a connection.
3. If the gate's serial monitor was open **from before the run**, send `LOOPSTAT`. `phone=1`: it holds a connection.
   `phone=0` and not listed: it stopped advertising. Do not open the monitor now: that can restart the gate.
4. Switch only the computer's Bluetooth off and on, then `info`. Found: note it. Not found: restart the gate, then `info`.

## 3. Power pulled
Switch the gate off at each moment, then on. Every time it must start, run normally, and take the update afterwards.
- [ ] At about 10%, 50% and 99%
- [ ] As soon as the display says RESTARTING
- [ ] While it says CHECKING. It goes back to the version before, which is right: that one was never accepted

"No battery reading" just after a restart is b16, not a fault in the battery: it knows its battery only 4 s after it
starts, and refuses until then. The tool waits and asks again. Never answer it with `--charged`. To be fixed in b17.

## 4. Link lost
- [ ] `update C:\dev\b16.eqfw --stop-at 50`. It drops the link, waits 20 s, and carries on from there, not from 0%.
- [ ] Walk the gate out of range during an update. When the tool says "link lost", count to 20 and come back. It carries
      on, not from 0%. The tool looks for 40 s: if it gives up, run the same command within 2 minutes of the loss.
- [ ] Close the tool at about 30%. After 2 minutes the gate is back to normal by itself. Do not run `info` before that:
      it counts as hearing from the phone, and the 2 minutes start again.

## 5. It must not time while updating
With the other gate still off, run `info` and keep the address it prints. Then switch the other gate on, same set, and
add `--address` with it to every command: without it the tool takes whichever gate it hears first.
- [ ] During an update, press B1 on the **other** gate. It stays on STARTING, "Other sensor is slow".
- [ ] During an update, B1 and B2 on the updating gate start nothing.
- [ ] Arm a run with B1, then start an update. Refused: "a run is armed or going".
- [ ] After it, time five runs with the pair. The times are normal.

## 6. Versions that are broken on purpose
Each must install, fail, and be undone by the gate itself. The tool then says `WENT BACK to the old version by itself`
and ends with FAILED, which is the right answer here. The distance is still 1.7 m.
- [ ] `update C:\dev\bad1.eqfw`: crashes at once
- [ ] `update C:\dev\bad2.eqfw`: hangs at once. Takes 90 s
- [ ] `update C:\dev\bad3.eqfw`: crashes after 15 s
- [ ] `update C:\dev\bad4.eqfw`: cannot read its sensor. Takes 60 s. The reason says `sensor`

## 7. Going back by hand
- [ ] Update once with b16, so there is a good version in both halves.
- [ ] Hold **B1 and B2**, switch on, and keep holding 5 s. It says GOING BACK, and `UPDATE?` shows the other half.
- [ ] Hold both for 2 s only: it starts as usual, and the settings are kept.
- [ ] `python firmware\tools\gate_update.py back` does the same over Bluetooth.

## 8. Refusals
- [ ] One wrong bit: refused as damaged at 100%, and the gate is fine.

  ```powershell
  $b = [IO.File]::ReadAllBytes("C:\dev\b16.eqfw"); $b[900000] = $b[900000] -bxor 1
  [IO.File]::WriteAllBytes("C:\dev\damaged.eqfw", $b)
  python firmware\tools\gate_update.py update C:\dev\damaged.eqfw
  ```
- [ ] With the battery under 30%: refused.

## 9. What b15 did
b16 changes nothing in how runs are timed or how beeps sound, but it is a new build:
- [ ] Repeat `GATE-V3-TEST.md` section 2b with the b15 app, and five ordinary runs.
- [ ] Sets 4 to 8 need the app from `feature/gate-ota`, and the pair and 8-gate tests in `MORE-SETS.md`.

Delete the `bad` files and their folders:
`Remove-Item C:\dev\bad?.eqfw, C:\dev\damaged.eqfw; Remove-Item -Recurse C:\dev\g2-bad?`
