# Plan: updating gates from the app

**The gate's half is built** (steps 1 to 8 and 12), in `gate-g2-b16-update`. Next is the bench test, step 13:
`GATE-UPDATE-TEST.md`. The app's half, steps 9 to 11, is not built. Messages: `BLE-CONTRACT.md`, section 20. Key: `SIGNING-KEY.md`.

Changed while building: the signature covers a short description of the file (version, board, size, checksum) and is
checked **before** anything is written, so a stranger cannot even spoil the spare half. Blocks are written and checked by
our own small piece of code, because the toolchain's Update library skips the signature silently if one build flag is missing.

## Recommendation
Send the new firmware over the Bluetooth link the app already has, one gate at a time, into the spare
half of the gate's memory. The gate checks a signature before using it, tries it once, and goes back
to the old version by itself if it does not start properly.

Wi-Fi would be faster, but the phone has to join the gate's own network, which on iPhone means extra
prompts and losing internet at the field.

## Before the 60 boards ship
A v3 board has no USB port. Without this, a fix means opening the case and using a serial adapter on PROG1, 60 times.

**The gate's half has to be in the firmware they ship with** (groundwork and gate, steps 1 to 8), and it has to be
proved on a bench gate (steps 12 and 13). A gate without it can never get it over the air.
**The app's half can come later** (steps 9 to 11), because the app updates through the App Store. A plain test tool
is enough to prove the gate's half.

The memory layout and the bootloader cannot be changed over the air, so they must be right on day one. Both are:
every g2 build sets the layout, and the installed toolchain's bootloader has rollback on. The signing key must be
built in on day one too. It can be replaced later, but only by an update signed with the old one.

## What already helps
- The toolchain's own Update library (3.3.7) can check a signature, so that part need not be written from scratch.
- g2 firmware uses the Minimal SPIFFS layout: two 1.9 MB halves. b15 is 1.25 MB, 63% of one, so it fits with room.
- Settings live in a separate area that an update does not touch.
- The installed ESP32 toolchain (3.3.7) has automatic rollback switched on.

## What gets in the way
- **a3 cannot be updated this way.** It has no code to receive an update. Every field gate needs one
  more USB flash first, and that flash must also set the Minimal SPIFFS layout.
- **Rollback is cancelled too early by default.** The Arduino core accepts a new version before our
  own `setup()` runs, so a version that crashes in `setup()` would be kept. We must override
  `verifyRollbackLater()` and accept the version ourselves after a health check.
- **Anyone nearby can send a gate commands today.** That is tolerable for a beep but not for firmware,
  so signing is required, not optional.
- **The app connects to one gate and the other listens by radio.** Each gate must be connected to in turn.

## Steps

### A. Groundwork
1. Agree the update messages and add them to `BLE-CONTRACT.md`: begin (version, board type, size,
   checksum, signature), data block with its position, finish, cancel, and a progress reply. Data goes
   through a new characteristic, because the current one takes 64 bytes at a time (32 before b15).
2. Add a "can be updated" capability bit, so the app offers it only to gates that support it.
3. Create the signing key. The private half stays off the repo, with a backup in a second place. The
   public half is built into the firmware.

### B. Gate
4. Refuse to start if a run is armed, the battery is under 30% or not sensed and unconfirmed, or the
   file is for another board type.
5. Write blocks to the spare half, and report the last good position so a dropped link can resume.
   Standalone timing is off and the display says "Updating, keep on".
6. At the end check size, checksum and signature. Only then mark the new half for the next start.
7. After restarting, run a health check: settings load, sensor sends frames or had already failed
   before the update, radio starts, Bluetooth advertises, and it has stayed up 30 s. Then accept the
   version. If it restarts first, the old version returns.
8. Add a manual way back: hold B1 and B2 at power-up for 5 s to switch halves.

### C. App
9. Ship the firmware file inside the app, so it works with no internet and is always a version that
   app was tested with.
10. Settings, Gates: "Update available", with both gates' versions. Update one gate, reconnect, confirm
    its version, then do the other.
11. Keep the screen awake, show progress, and block timing until both gates are done. Say so plainly
    if they end on different versions.

### D. Proving it
12. Extend the PC simulator with a fake flash and cut power at every block, during the switch, and in
    the health check. Every case must end on a working version.
13. On a bench gate: 50 updates in a row, power pulled at 10%, 50%, 99% and during the first restart,
    the phone walked out of range, the app killed, and a deliberately crashing version.
14. Time a real transfer. I have no measured Bluetooth speed for these gates. At 10 KB a second the
    file would take about 2 minutes, and at 5 about 4, so design for a few minutes per gate.
15. Release to your own gates, then one friendly team, then everyone.

## Risks

| Risk | What limits it |
|---|---|
| Power lost while writing | The running half is never touched; it starts as before |
| New version crashes on start | Automatic rollback, once rollback is deferred as above |
| New version starts but times badly | Health check cannot see this. Bench test each release; manual way back |
| Wrong or tampered file | Signature and board type checked before the switch |
| Signing key lost | Gates can then only be updated by USB. Two backups |
| Signing key stolen | Someone nearby could install firmware. USB flash with a new key to recover |
| Gates on different versions | New messages stay additive, so mixed pairs still time. App prompts to finish |
| Older version cannot read newer settings | Never change the meaning of a saved setting; add new ones |
| Writing flash pauses the gate | Updates refused while anything is timing |

An update cannot safely change the memory layout or the bootloader. Get both right in the USB flash.

## Recovering a gate after a failed update

| What you see | What to do |
|---|---|
| App lost the gate part way | Reconnect. The update resumes, or start it again. The gate still runs the old version |
| "Update failed", old version shown | Nothing is broken. Charge the gate and try again |
| Restarts a few times, then works | It rolled back by itself. Do not retry that version |
| Starts but misbehaves | Hold B1 and B2 at power-up for 5 s to go back to the previous version |
| Bare gate with no buttons | Use "Go back to the previous version" in the app |
| Completely dead | Open the case and flash by serial: PROG1 on a v3 board, USB on a current one. See `V3-BRING-UP.md`, section 3. Keep Erase All Flash **Disabled** and the settings survive |

## Order of work
Do not start until gate-v3 has passed its bench test. Then build A and B, and put them in the **same**
USB flash that moves field gates to g2, so nobody has to open a gate twice.
