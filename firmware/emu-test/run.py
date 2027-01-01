"""Runs the update code on Espressif's ESP32 emulator, with the real bootloader. Started by
scripts/verify-update-emu.mjs.  run.py <qemu> <dir with first.bin and *.eqfw> [scenario ...]
The gate's flash is a file, and a power cut is killing the emulator."""
import asyncio, atexit, os, random, shutil, socket, subprocess, sys, time
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "tools"))
from gate_update import File, Refused, Updater  # noqa: E402 - the same code the bench tool uses

QEMU, DIR, ONLY = sys.argv[1], sys.argv[2], sys.argv[3:]
fails = 0


def tag(n):
    return "emu-" + n.ljust(5, "_")


def check(what, ok, more=""):
    global fails
    print(f"  {'ok  ' if ok else 'FAIL'}  {what}{'' if ok or not more else '  (' + str(more) + ')'}", flush=True)
    fails += not ok
    if not ok and Gate.last:                              # when everything happened
        print("        " + "\n        ".join(Gate.last.timed[-25:]), flush=True)


class Gate:
    last = None
    block = 182

    def __init__(self, name, start="first.bin"):
        self.flash = os.path.join(DIR, f"flash-{name}.bin")
        shutil.copyfile(os.path.join(DIR, start), self.flash)
        self.inbox, self.log, self.proc = asyncio.Queue(), "", None
        self.timed, self.t0 = [], time.time(); Gate.last = self

    async def on(self):
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]
        self.proc = subprocess.Popen([QEMU, "-nographic", "-machine", "esp32", "-drive", f"file={self.flash},if=mtd,format=raw",
            "-global", "driver=timer.esp32.timg,property=wdt_disable,value=true", "-monitor", "none",
            "-serial", f"tcp:127.0.0.1:{port},server=on,wait=on"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        atexit.register(self.proc.kill)                   # never left running, whatever goes wrong
        for _ in range(100):
            try:
                self.r, self.w = await asyncio.open_connection("127.0.0.1", port); break
            except OSError:
                await asyncio.sleep(0.1)
        self.due = False
        self.task = asyncio.create_task(self.read()); self.push = asyncio.create_task(self.nudge())
        return self

    async def read(self):
        try:
            while line := await self.r.readline():
                t = line.decode("latin1").strip()
                if t[:3] == "N81" or t[:4] == "ets ":
                    self.due = False
                if t[:3] == "N81":
                    self.inbox.put_nowait(bytes.fromhex(t[1:]))
                else:
                    self.log += t + "\n"
                    if t[:1] == "[" or t[:4] in ("rst:", "Guru"):
                        self.timed.append(f"{time.time() - self.t0:7.1f} s  {t[:110]}")
        except (OSError, ValueError):
            pass

    async def nudge(self):
        """The emulated serial port can sit on the last few bytes until more come. An empty line does nothing else.
        Only while an answer is due: bytes that come while it starts up crash the emulator."""
        try:
            while True:
                await asyncio.sleep(0.1)
                if self.due:
                    self.w.write(b"\n"); await self.w.drain()
        except OSError:
            pass

    async def write(self, frame, reply):
        self.due = True
        self.w.write(b"W" + frame.hex().encode() + b"\n")
        await self.w.drain()

    async def until(self, text, timeout=100, since=0):
        end = time.time() + timeout
        while time.time() < end:
            if text in self.log[since:]:
                if time.time() - end + timeout > 15: print(f"        (waited {time.time() - end + timeout:.0f} s for {text!r})")
                return True
            await asyncio.sleep(0.05)
        return False

    async def cut(self):
        self.proc.kill(); self.proc.wait(); self.task.cancel(); self.push.cancel()
        self.log = ""; self.inbox = asyncio.Queue()


async def ready(g, name, half, trial, cm=180, since=0):
    if not await g.until("[ready]", since=since):
        return False
    t = g.log[since:]
    boot = [x for x in t.splitlines() if x.startswith("[boot]")][-1]
    return f"{name} (emulator) from app{half}" in boot and f"trial={trial} cm={cm}" in t[t.rindex("[ready]"):]


def file(n):
    return File(os.path.join(DIR, f"{n}.eqfw"))


async def good(name):
    """a good version: installed, on trial, accepted, and still there after a power cycle; then the next, into the first half"""
    g = await Gate(name).on()
    check("the first version starts from half 0, flashed by cable: no trial", await ready(g, tag("a"), 0, 0), g.log[-300:])
    t0 = time.time(); mark = len(g.log)
    check("the signed file is accepted and sent", await Updater(g).send(file("b")))
    print(f"        {len(file('b').image)} bytes in {time.time() - t0:.1f} s")
    check("the real bootloader starts it from half 1, ON TRIAL", await ready(g, tag("b"), 1, 1, since=mark), g.log[mark:][-400:])
    check("it accepts itself", await g.until(tag("b") + " (emulator) accepted", 60, mark), g.log[mark:][-500:])
    s = await Updater(g).info(); check("and reports it", s.state == 0 and s.result == 1 and s.flags == 3, s)
    await g.cut(); await g.on(); check("after a power cycle it is still that version, with no trial", await ready(g, tag("b"), 1, 0), g.log[-300:])
    mark = len(g.log); await Updater(g).send(file("a")); check("the next update goes into half 0", await ready(g, tag("a"), 0, 1, since=mark), g.log[mark:][-300:])
    check("and is accepted", await g.until(tag("a") + " (emulator) accepted", 60, mark), g.log[mark:][-500:])
    mark = len(g.log); await g.write(b"\x05", True); check("going back by hand starts the one before", await ready(g, tag("b"), 1, 1, since=mark), g.log[mark:][-300:])
    await g.until("accepted", 60, mark); s = await Updater(g).info(); check("and it is kept", s.result == 3, s)
    await g.cut()


async def refuse(name):
    """the real signature check"""
    g = await Gate(name).on(); await ready(g, tag("a"), 0, 0)
    async def says(f):
        try:
            await Updater(g).send(f); return "accepted"
        except Refused as e:
            return str(e)
    f = file("b"); f.sig = bytes([f.sig[0] ^ 1]) + f.sig[1:]; check("one bit of the signature changed", "wrong signature" in await says(f))
    f = file("b"); f.about = f.about[:5] + bytes([f.about[5] ^ 1]) + f.about[6:]; check("one bit of the description changed", "wrong signature" in await says(f))
    f = file("b"); f.sig = bytes(64); check("no signature (zeros)", "wrong signature" in await says(f))
    f = file("other-key"); check("a proper signature by somebody else's key", "wrong signature" in await says(f))
    f = file("b"); f.image = f.image[:90000] + bytes([f.image[90000] ^ 1]) + f.image[90001:]; why = await says(f); check("signed, then one bit of the program changed", "damaged" in why, why)
    mark = len(g.log); check("and then the real one still goes in", await says(file("b")) == "accepted" and await ready(g, tag("b"), 1, 1, since=mark))
    await g.cut()


async def bad(name):
    """a version that is bad in one way undoes itself, with the real bootloader"""
    kind = name.split("-")[1]
    g = await Gate(name).on(); await ready(g, tag("a"), 0, 0); mark = len(g.log)
    check("installed", await Updater(g).send(file(kind)))
    check("it started", await g.until(tag(kind) + " (emulator) from app1", 30, mark), g.log[mark:][-300:])
    back = await g.until("[ready] trial=0 cm=180", 240, mark)
    check("and the old version came back by itself", back and await g.until(tag("a") + " (emulator) from app0", 1, mark), g.log[mark:][-400:])
    n = g.log[mark:].count(tag(kind) + " (emulator) from app1"); check("after one try", n == 1, n)
    s = await Updater(g).info(); check("and says why", s.result == 2 and s.went == (8 if kind == "sick" else 0x80), s)
    await g.cut(); await g.on(); check("a power cycle later it is still the old version", await ready(g, tag("a"), 0, 0))
    mark = len(g.log); check("and a good version still goes in", await Updater(g).send(file("b")) and await g.until(tag("b") + " (emulator) accepted", 90, mark), g.log[mark:][-400:])
    await g.cut()


async def power(name):
    """power cut at random moments: during the transfer, at the switch, in the trial"""
    rnd = random.Random(name); g = Gate(name); new = 0; old = 0; part = int(name.split("-")[1])
    for i in range(7):
        await g.on()
        if not await g.until("[ready]"):
            check(f"cut {i}: starts again", False, g.log[-300:]); return
        u = Updater(g); s = await u.info(); here = s.flags & 2; f = file("a" if here else "b")
        if s.state == 3:
            await asyncio.sleep(6); s = await u.info()
        ok = s.state == 0 and s.name in (tag("a"), tag("b"))
        mark = len(g.log)
        if part == 1:                                     # somewhere in the transfer
            where = f"at {rnd.randrange(1, 100)}%"; t = asyncio.create_task(u.send(f)); pct = int(where[3:-1])
            while not t.done() and not (u.last and u.last.size and u.last.at * 100 >= pct * u.last.size): await asyncio.sleep(0.001)
            await g.cut(); t.cancel()
            try: await t
            except (asyncio.CancelledError, Exception): pass
            expect = None
        else:                                             # from "all sent" to well into the trial
            sent = await u.send(f); ms = rnd.randrange(0, 900) if part == 2 else rnd.randrange(900, 6500)
            await asyncio.sleep(ms / 1000); where = f"{ms} ms after the last byte"; taken = "accepted" in g.log[mark:]; await g.cut()
            expect = taken
        await g.on(); up = await g.until("[ready]"); s = await Updater(g).info()
        moved = (s.flags & 2) != here; new += moved; old += not moved
        ok = ok and up and "cm=180" in g.log and s.name in (tag("a"), tag("b"))
        if part == 1: ok = ok and not moved and s.state == 0
        if expect: ok = ok and moved
        check(f"cut {where}: it starts, on the {'new' if moved else 'old'} version{', on trial' if s.state == 3 else ''}", ok, str(s) + g.log[-300:])
        await g.cut()
    print(f"        {old} stayed on the old version, {new} on the new one")


ALL = {"good": good, "refuse": refuse, "bad-crash": bad, "bad-hang": bad, "bad-sick": bad, "bad-later": bad, "power-1": power, "power-2": power, "power-3": power}


async def main():
    g = Gate("start-" + "-".join(ONLY)); await g.on(); up = await g.until("[ready]"); log = g.log[-800:]; await g.cut()
    if not up:
        print(f"FAIL  the emulator does not start the test program at all:\n{log}"); return 1
    if not ONLY:                                          # each in its own process, a few at a time
        todo, code = list(ALL), 0
        async def worker():
            nonlocal code
            while todo:
                n = todo.pop(0)
                p = await asyncio.create_subprocess_exec(sys.executable, __file__, QEMU, DIR, n, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
                out, _ = await p.communicate(); print(out.decode(errors="replace").rstrip(), flush=True); code |= p.returncode
        await asyncio.gather(*(worker() for _ in range(min(5, max(2, (os.cpu_count() or 4) // 3)))))
        return code
    for n in ONLY:
        print(f"[{n}] {ALL[n].__doc__}")
        try:
            await ALL[n](n)
        except Exception as e:  # noqa: BLE001 - a stuck gate is a failure, not a crash of the test
            check(f"{type(e).__name__}: {e}", False)
    return 1 if fails else 0

sys.exit(asyncio.run(main()))
