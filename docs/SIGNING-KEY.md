# The signing key for gate updates

A gate takes an update only if it was signed with this key. That stops anyone nearby from putting their own
software on a gate.

**If the key is lost, no gate can be updated from a phone again.** Each one would need its case opened and a cable.
It cannot be recovered or made again. So make it once, back it up twice, and prove both backups before the 60 boards
are flashed.

There are two parts, and you need both:

| Part | What it is |
|---|---|
| The **key file** | `equalsplit-gate-key.pem`, a small text file, locked with a password |
| The **password** | Only you know it. Nobody can reset it, and it is stored nowhere |

Keep them in different places. Someone who finds only one of them can do nothing with it.

You need: 15 minutes, two USB sticks, paper, and a pen.

## 1. Make the key (once, ever)
1. Choose the password: at least 16 characters, for example five unrelated words. **Write it on paper first.**
2. In PowerShell, in the project folder on branch `feature/gate-ota`:

   ```powershell
   node scripts/gate-key.mjs new
   ```
3. Type the password twice. You see only stars.
4. It prints a **key number** of 8 characters. Write that on a second piece of paper: this is your **key card**.

The key file is now in `C:\Users\<you>\EqualSplit-signing-key\`. That folder is outside the project and outside
OneDrive, on purpose.

## 2. Back up the key file, twice
1. Plug in the first USB stick. Say it is drive `E:`.

   ```powershell
   Copy-Item "$HOME\EqualSplit-signing-key\equalsplit-gate-key.pem" E:\
   ```
2. Do the same with the second stick.
3. Label both "EqualSplit gate key" and the key number. Not the password.
4. Keep one at home and the other in **another building**: a relative's house or a bank box. A fire or a burglary must
   not take both.

A USB stick can fail after some years unused. Repeat step 4 below once a year.

## 3. Keep the password, twice
1. Save it in your password manager.
2. Put the paper in a sealed envelope, **not** in the same place as either stick.

## 4. Prove each backup
A backup you have not tested is a guess. With each stick plugged in:

```powershell
node scripts/gate-key.mjs check E:\equalsplit-gate-key.pem
```

Type the password **from your password manager for one stick, and from the paper for the other**. That tests all four.

Pass: `This copy works. Key number ...`, with the number on your key card.

## 5. Save the public half in the project
Step 1 also wrote `firmware/gate-g2/update_key.h`. It is the public half: it can only check signatures, so it is safe to
share, and every build needs it.

```powershell
git add firmware/gate-g2/update_key.h
git commit -m "The public half of the gate signing key"
git push
```

## Never
- Put the key file in the project, in OneDrive, in an email or in a chat, including to Claude.
- Type the password anywhere except at these commands' own prompt.
- Make a second key because the first is mislaid. Find a backup instead.

## On each gate
Serial command `UPDATE?` prints `key=` and the key number. It must match the card. `BOARD-CHECKLIST.md` includes this.

## If something goes wrong

| What happened | What to do |
|---|---|
| This computer is lost or replaced | Copy the file from a stick back to the folder in step 1. Run `check` |
| One stick is lost | Nobody can use it without the password. Make a new copy and check it |
| A stick **and** the password may be in someone's hands | They could sign an update, but must stand within Bluetooth range to send it. Tell Claude: the next update can switch the gates to a new key, signed with this one |
| All copies, or the password, are gone | Gates keep working, but take no more updates from a phone. A new key reaches them only by cable |
