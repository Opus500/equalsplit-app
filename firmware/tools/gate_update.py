#!/usr/bin/env python3
"""Updates a gate over Bluetooth from a computer: the bench tool for docs/GATE-UPDATE-TEST.md.

  pip install bleak            (once)
  python gate_update.py info
  python gate_update.py update gate-g2-b16-update.eqfw
  python gate_update.py update FILE --times 50        again and again, into each half in turn
  python gate_update.py update FILE --stop-at 50      drop the link at 50%, wait, then carry on
  python gate_update.py back                          go back to the previous version

Switch the other gate off first: it takes the first gate it finds (or --address AA:BB:...).
The messages are in docs/BLE-CONTRACT.md, section 20.
"""
import argparse, asyncio, struct, sys, time

SERVICE = "7e5d0001-9a1b-4c2d-8e3f-1a2b3c4d5e6f"
UPDATE = "7e5d0006-9a1b-4c2d-8e3f-1a2b3c4d5e6f"
STATES = ["idle", "receiving", "restarting", "new version on trial"]
WHY = ["ok", "a run is armed or going", "battery under 30%", "no battery reading: add --charged if it is charged",
       "a new version is still on trial: wait 30 s", "bad request", "the file is for another board", "too big",
       "wrong signature: made with another key, or changed", "the gate could not write its memory", "a block was lost",
       "not all of it has arrived", "what arrived is damaged", "stopped", "nothing heard for 2 minutes", "no previous version"]
RESULTS = ["none yet", "installed and accepted", "WENT BACK to the old version by itself", "went back by hand"]
HEALTH = {1: "settings changed", 2: "sensor", 4: "radio", 8: "Bluetooth", 0x80: "it restarted or hung"}
WINDOW = 6000            # the gate has room for 8 KB it has not written yet


class Status:
    def __init__(self, d):
        self.state, self.why = d[1], d[2]
        self.at, self.size = struct.unpack_from("<II", d, 3)
        self.whole = len(d) >= 47
        if self.whole:
            self.result, self.went, self.flags, self.fw = d[11], d[12], d[13], d[14]
            self.name = bytes(d[15:47]).split(b"\0")[0].decode("latin1")

    def __str__(self):
        # An idle gate repeats its last answer until it restarts: old news, not how it is now.
        s = STATES[self.state] + (f", {'its last answer was: ' if self.state == 0 else ''}{WHY[self.why]}" if self.why else "")
        if self.whole:
            s = f"{self.name} (version {self.fw}), half {2 if self.flags & 2 else 1}: {s}. Last update: {RESULTS[self.result]}"
            if self.result == 2:
                s += " (" + ", ".join(v for k, v in HEALTH.items() if self.went & k) + ")"
            s += ". Previous version: " + ("yes" if self.flags & 1 else "none")
        return s


class Refused(Exception):
    pass


class File:
    def __init__(self, path):
        d = open(path, "rb").read()
        if d[:8] != b"EQFW0001" or len(d) < 1200:
            raise SystemExit(f"{path} is not a signed update. Make one with scripts/gate-sign.mjs")
        self.about, self.sig, self.image = d[8:84], d[84:148], d[148:]
        if struct.unpack_from("<I", self.about, 8)[0] != len(self.image):
            raise SystemExit(f"{path} is cut short")
        self.name = self.about[44:].split(b"\0")[0].decode("latin1")


class Updater:
    """The phone's half of the protocol, over anything with write(bytes, reply) and an inbox of frames."""

    def __init__(self, link):
        self.link, self.last = link, None

    async def status(self, timeout):
        d = await asyncio.wait_for(self.link.inbox.get(), timeout)
        if d and d[0] == 0x81:
            self.last = Status(d)
        return self.last

    def drain(self):
        while not self.link.inbox.empty():
            self.link.inbox.get_nowait()

    async def ask(self, frame, timeout=3.0, tries=4):
        for _ in range(tries):
            self.drain()
            await self.link.write(frame, True)
            try:
                return await self.status(timeout)
            except asyncio.TimeoutError:
                pass
        raise ConnectionError("the gate does not answer")

    async def info(self):
        return await self.ask(b"\x06")

    async def send(self, f, charged=False, stop_at=None, progress=None):
        # Once only: an answer does not say which question it is for, so a second BEGIN could leave a
        # late "wrong signature" to be taken for the answer about the next file.
        s = await self.ask(b"\x01" + bytes([1 if charged else 0]) + f.about + f.sig, timeout=30, tries=1)
        if s.state != 1 or s.why:
            raise Refused(WHY[s.why])
        at = got = s.at
        if at:
            say(f"  the gate kept what it had: carrying on from {at * 100 // len(f.image)}%")
        size, block = len(f.image), self.link.block - 5
        while got < size:
            while at < size and at - got + block <= WINDOW:
                await self.link.write(b"\x02" + struct.pack("<I", at) + f.image[at:at + block], False)
                at = min(size, at + block)
            if stop_at is not None and got >= stop_at:
                return False
            try:
                s = await self.status(3.0)
            except asyncio.TimeoutError:
                s = await self.ask(b"\x06")          # silence: ask where it is, and go on from there
                at = s.at
            if s.state != 1:
                raise Refused(WHY[s.why])
            got = s.at
            if s.why == 10:                           # a block was lost
                at = got
            if progress:
                progress(got, size)
        s = await self.ask(b"\x03", timeout=15)
        while s.state == 1 and s.why not in (11, 12):     # a late word about the last block
            s = await self.status(15)
        if s.state != 2:
            raise Refused(WHY[s.why])
        return True


def say(text):
    print(f"{time.strftime('%H:%M:%S')} {text}", flush=True)


def verdict(heard, others, held):
    """Which side is stuck, from one scan that looks at everything. heard: the gate was in it."""
    if heard:
        return "The gate IS advertising and this computer hears it. So the trouble is in connecting, not a silent gate."
    if held:
        return "THIS COMPUTER still holds a connection to the gate, and a connected gate does not advertise."
    if others:
        return (f"This computer hears {others} other Bluetooth devices but not the gate. That points to THE GATE: silent, "
                "or holding a connection that is gone.")
    return "This computer hears no Bluetooth device at all. That points to THIS COMPUTER."


async def diagnose(address):
    """After "No gate found". It only listens: nothing here may wake either side up."""
    from bleak import BleakScanner
    say("looking at everything in range for 15 s, to see which side is stuck")
    held = None
    try:
        async with BleakScanner() as scan:
            await asyncio.sleep(15)
            seen = scan.discovered_devices_and_advertisement_data
            try:                                          # macOS only, and not a public part of bleak
                from CoreBluetooth import CBUUID
                m = scan._backend._manager.central_manager
                held = len(m.retrieveConnectedPeripheralsWithServices_([CBUUID.UUIDWithString_(SERVICE)])) > 0
            except Exception:
                pass
    except Exception as e:
        say(f"the scan itself failed ({type(e).__name__}: {e}). That points to THIS COMPUTER.")
        return
    gates = [(d, a) for d, a in seen.values() if d.address == address or SERVICE in [u.lower() for u in a.service_uuids]
             or "EqualSplit" in (a.local_name or d.name or "")]
    for d, a in gates:
        say(f"  heard {a.local_name or d.name} at {a.rssi} dBm")
    say(f"  other devices heard: {len(seen) - len(gates)}. Connection held by this computer: "
        + {None: "cannot tell", True: "yes", False: "no"}[held])
    say(verdict(bool(gates), len(seen) - len(gates), held))
    say("DO NOT RESTART ANYTHING YET: docs/GATE-UPDATE-TEST.md, \"No gate found\".")


class Bluetooth:
    def __init__(self, address=None):
        self.address, self.inbox, self.client = address, asyncio.Queue(), None

    async def open(self, timeout=40):
        from bleak import BleakClient, BleakScanner
        end = time.time() + timeout
        while time.time() < end:
            c, stage = None, "scanning"
            try:
                d = await (BleakScanner.find_device_by_address(self.address, 8) if self.address else
                           BleakScanner.find_device_by_filter(lambda d, a: SERVICE in [u.lower() for u in a.service_uuids], 8))
                if not d:
                    continue
                stage = "heard it, but could not connect"
                c = BleakClient(d)
                await asyncio.wait_for(c.connect(), 45)
                stage = "connected, but it did not answer"
                u = c.services.get_characteristic(UPDATE)
                if not u:
                    await c.disconnect()
                    raise SystemExit("This gate has no update support: it needs gate-g2-b16 or later, by cable. If it has it, switch Bluetooth on this computer off and on.")
                await asyncio.wait_for(c.start_notify(u, lambda _, d: self.inbox.put_nowait(bytes(d))), 15)
                self.client, self.address = c, d.address
                for _ in range(20):                       # the size is agreed a moment after connecting
                    if u.max_write_without_response_size > 20:
                        break
                    await asyncio.sleep(0.25)
                # The gate takes 252 bytes at most, and the longest block the phone may send is 3 under the MTU.
                self.block = min(252, max(20, u.max_write_without_response_size))
                return self
            except (OSError, asyncio.TimeoutError, Exception) as e:  # noqa: B014 - each platform has its own
                if isinstance(e, SystemExit):
                    raise
                say(f"  trying again: {stage} ({type(e).__name__})")
                if c:                                     # a connection left open keeps the gate from advertising
                    try:
                        await asyncio.wait_for(c.disconnect(), 5)
                    except (Exception, asyncio.TimeoutError):
                        say("  and the connection would not close")
                await asyncio.sleep(1)
        say("no gate found")
        await diagnose(self.address)
        raise SystemExit("No gate found. Is it on, near, and not connected to a phone?")

    async def write(self, frame, reply):
        from bleak.exc import BleakError
        if not self.client or not self.client.is_connected:
            raise ConnectionError("link lost")
        try:
            await self.client.write_gatt_char(UPDATE, frame, response=reply)
        except BleakError as e:                           # the gate went away during the write
            raise ConnectionError(str(e)) from e

    async def close(self):
        if self.client:
            try:
                await asyncio.wait_for(self.client.disconnect(), 5)
            except (Exception, asyncio.TimeoutError):
                pass


def bar(t0):
    shown = [-1]
    def p(got, size):
        pct = got * 100 // size
        if pct != shown[0]:
            shown[0] = pct
            print(f"\r  {pct:3d}%  {got / 1024 / max(0.1, time.time() - t0):.1f} KB/s ", end="", flush=True)
    return p


async def hello(a):
    """Connected, and it has answered."""
    for attempt in range(3):
        link = await Bluetooth(a.address).open()
        a.address = link.address
        try:
            u = Updater(link)
            return link, u, await u.info()
        except (ConnectionError, OSError, asyncio.TimeoutError) as e:
            say(f"  link lost ({e}): connecting again")
            await link.close()
    raise SystemExit("gave up: it connects but does not answer")


async def one(f, a, n):
    link, u, before = await hello(a)
    say(f"{n}: {before}")
    t0 = time.time()
    done = False
    stop = len(f.image) * a.stop_at // 100 if a.stop_at is not None else None
    for attempt in range(6):
        try:
            try:
                done = await u.send(f, a.charged, stop, bar(t0))
            except Refused as e:
                if str(e) != WHY[3]:
                    raise
                # b16 knows its battery only 4 s after it starts. A gate that never knows is still refused.
                say("  no battery reading yet: it may have just started. Asking once more in 6 s")
                await asyncio.sleep(6)
                done = await u.send(f, a.charged, stop, bar(t0))
            if done:
                break
            print("\n  dropping the link here, for 20 s")
            stop = None
            await link.close(); await asyncio.sleep(20)
        except (ConnectionError, OSError, asyncio.TimeoutError) as e:
            print(); say(f"  link lost ({e}): connecting again")
            await link.close()
        link = await Bluetooth(a.address).open(); u = Updater(link)
    if not done:
        raise SystemExit("gave up")
    print(); say(f"  sent in {time.time() - t0:.0f} s. It restarts, and is on trial for 30 s")
    await link.close()
    await asyncio.sleep(6)
    end = time.time() + 130
    while time.time() < end:
        link = await Bluetooth(a.address).open(max(20, end - time.time()))   # one that hangs is silent for 90 s
        try:
            s = await Updater(link).info()
            if s.state == 0:
                say(f"  {s}")
                await link.close()
                return s.result == 1 and bool(s.flags & 2) != bool(before.flags & 2)
        except (ConnectionError, OSError, asyncio.TimeoutError):
            pass
        await link.close()
        await asyncio.sleep(5)
    return False


async def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("what", choices=["info", "update", "back"])
    p.add_argument("file", nargs="?")
    p.add_argument("--address")
    p.add_argument("--times", type=int, default=1)
    p.add_argument("--stop-at", type=int, metavar="PERCENT")
    p.add_argument("--charged", action="store_true", help="for a gate with no battery reading: you have checked it")
    a = p.parse_args()
    try:
        if a.what == "update":
            if not a.file:
                p.error("give the .eqfw file")
            f = File(a.file)
            good = 0
            for i in range(a.times):
                if not await one(f, a, i + 1):
                    print(f"FAILED at update {i + 1}: {good} worked before it")
                    return 1
                good += 1
            print(f"PASS: {good} of {a.times} updates")
            return 0
        link, u, s = await hello(a)
        print(await u.ask(b"\x05") if a.what == "back" else s)
        print(f"address: {a.address}   (with two gates on, add: --address {a.address})")
        await link.close()
        return 0
    except Refused as e:
        print(f"\nThe gate refused: {e}")
        return 1


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
