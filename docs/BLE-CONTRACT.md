# EqualSplit BLE / Wire Contract v2 — write-once gate

The frozen wire contract between the **phone app** and the **gates**. v2 makes the gate
*dumb and permanent*: it timestamps physical events and broadcasts raw packets. It has no
concept of drills, splits, modes, or "when a run ends." All meaning lives in the app.

> **Protocol version: 2.** Reported in `STATUS_REPLY` / legacy `Status`. v1 (the high-level
> `STATE/GO/SPLIT/FINISH` contract) remains live during the phased migration (§13); its full
> text is in git history.

### The one rule

> **The gate may know about TIME. It must not know about MEANING.**
> Time-sync plumbing is allowed (so cross-gate timestamps are comparable). Computing a
> split, deciding a run is over, or knowing what a "mode" is — forbidden. Those are the app.

### Frozen vs app-owned

| FROZEN (write-once — never changes without a reflash) | APP-OWNED (changes freely, no reflash) |
|---|---|
| The frame-type number space (§5) | Run start/finish rules, modes, drills |
| Event frame layout (§7) + command/reply layouts (§8–9) | Per-mode timeouts (no gate timeout exists) |
| The shared-clock invariant (§4, §11) | Threshold *values* / presets (gate just accepts `SET_THRESHOLD`) |
| Command set + `gate_id` targeting (§8) | All split/lap/reaction interpretation |
| Gate-ID assignment & discovery flow (§10) | What the OLED shows, button meaning |

New feature later = new app interpretation of the **same** raw stream = no reflash. The
only thing that ever needs a USB reflash is a firmware *bug* (OTA is removed).

---

## 1. Topology

```
        ┌─────────── ESP-NOW broadcast (FF:FF:FF:FF:FF:FF) ───────────┐
        ▼                                                             ▼
   GATE (any)  ◀── time-sync beacons ──▶  GATE (any)  ◀── ... ──▶  GATE (any)
        ▲  every gate runs IDENTICAL firmware; whichever one the phone
        │  connects to is the BRIDGE for that session and relays the
        │  broadcast stream up over BLE. No gate is special.
     BLE GATT
        ▲
        │
     Phone (BLE central, owns ALL meaning)
```

- Every gate runs the **same binary**. Peripherals are feature-detected at boot.
- Gates broadcast over ESP-NOW to `FF:FF:FF:FF:FF:FF`; **no gate knows another gate's MAC**.
  Power on a new gate, it broadcasts, done — open-ended gate count, zero reflash.
- The phone connects to **one** gate (the **bridge**). The bridge relays every gate's events
  (and heartbeats) up over BLE, and relays targeted commands back down over ESP-NOW.
- Cross-gate timestamps are made comparable **on the gates** (§4), so the app never needs a
  per-gate clock offset — only a single display offset to the bridge (§11).

---

## 2. Conventions

- **Endianness:** little-endian for all multi-byte integers.
- **Time unit on the wire: raw `uint32` microseconds**, in the *shared gate-network clock*
  (§4). Wraps every ~71.6 min; the app uses signed-32 modular subtraction (`sdiff32`) for
  all interval math and re-syncs the display offset per session. **Rounding to ms is now an
  app concern** (the gate sends raw µs; the app rounds for display/storage). This is a change
  from v1, where the gate rounded — the gate no longer produces "result" numbers at all.
- **MTU:** all frames here are ≤ 20 bytes (default 23-byte ATT MTU) **except** `ASSIGN_IDS`
  for > 2 gates (§8); negotiate a larger MTU or chunk when gate count grows. The 2-gate
  product fits comfortably.
- `gate_id`: `0` = unassigned; `1..0xFE` = assigned; `0xFF` = "all gates" (command target only).

---

## 3. Services & characteristics (GATT)

Base UUID `7E5D00xx-9A1B-4C2D-8E3F-1A2B3C4D5E6F` — **reused from v1**, only PROTO_VER bumps.

| Characteristic | UUID | Props | v2 purpose |
|---|---|---|---|
| **Timing Service** | `7E5D0001-…` | — | container, advertised |
| Command | `7E5D0002-…` | Write w/ response (variable length) | phone → bridge command frames (§8) |
| Event | `7E5D0003-…` | Notify | bridge → phone: relayed events, heartbeats, replies (§7,§9,§10) |
| *LastResult* `7E5D0004` | — | Read+Notify | **legacy v1 only**, removed at cutover (§13) |
| *Status* `7E5D0005` | — | Read+Notify | **legacy v1 only**, removed at cutover (§13) |

**End state:** a single Command + single Event characteristic, everything discriminated by
the frame-type byte. `0004`/`0005` exist only so the v1 pipeline keeps working during phase-in.

**Advertising:** name `EqualSplit-Gx`, advertises the Timing Service UUID; the app scans by
**service UUID**, not name (any gate is a valid bridge).

---

## 4. The shared-clock invariant (closes the cross-gate gap)

Each gate's `micros()` is accurate relative to itself but boots at a different instant and
drifts. To make `gate2_micros − gate1_micros` a *true* interval, the gates agree on a shared
timebase **before any timestamp reaches the app**:

- Gates exchange periodic **`TIME_SYNC`** beacons over ESP-NOW (§10) and maintain a per-gate
  offset into one shared gate-network clock. The election/algorithm is **firmware-internal**
  and may evolve (it is gate↔gate only and never reaches the app).
- **Invariant the app relies on:** *every `micros` value in an event frame on the wire is
  already expressed in the shared gate-network clock.* Therefore any two event timestamps are
  directly comparable — the app subtracts them and gets a real interval, with **no per-gate
  offset bookkeeping**.

Consequences:
- **Same-gate intervals** (e.g. `BEAM_BREAK → BEAM_CLEAR` = dwell): exact, zero sync needed.
- **Cross-gate intervals** (split = `BEAM_BREAK(g2) − BEAM_BREAK(g1)`): valid because both are
  shared-clock — but **only once `time_synced` is set** (§9 caps). Until then the app treats
  cross-gate splits as untrustworthy and shows no number.
- **Transmission latency never affects accuracy:** timestamps are captured at edge time,
  before anything is sent. Late delivery = late *display*, never a wrong number. The app sorts
  by timestamp.

---

## 5. Frame-type number space (FROZEN, globally disjoint)

Byte 0 of every frame — on the Command channel, the Event channel, **and** ESP-NOW — is a
single disjoint registry, so the medium is never ambiguous. Ranges are also chosen to **avoid
the legacy v1 numbers** (commands `0x01–0x06`, events `0x10–0x15,0x1E`) so both contracts can
share the BLE channels during phase-in (§13).

| Range | Class | Members |
|---|---|---|
| `0x01–0x0F` | **Events** (gate-emitted, broadcast + relayed) | `0x01 BEAM_BREAK`, `0x02 BEAM_CLEAR`, `0x03 BUZZER_FIRED`, `0x04 BUTTON_PRESS`, `0x05 GATE_RUN` (g2 b14, §19), `0x06–0x0F` reserved |
| `0x10–0x1F` | *(avoid — legacy v1 event types live here until cutover)* | — |
| `0x20–0x2F` | **Link / discovery** | `0x20 HEARTBEAT`, `0x21 TIME_SYNC` (gate↔gate, firmware-internal payload), `0x22–0x2F` reserved |
| `0x30–0x3F` | **Commands** (phone → gate; relayed gate → gate) | `0x30 ASSIGN_IDS`, `0x31 SET_THRESHOLD`, `0x32 BUZZER_FIRE`, `0x33 CLEAR_QUEUE`, `0x34 PING`, `0x35 GET_STATUS`, `0x36 SET_PARAM`, `0x37 RUN_HINT`, `0x38–0x3F` reserved |
| `0x40–0x4F` | **Replies** (gate → phone) | `0x40 PING_REPLY`, `0x41 STATUS_REPLY`, `0x42–0x4F` reserved |

`event_type` 0x03/0x04 are **reserved now even though the buzzer is unwired and buttons may be
absent** — that is the point of freezing: the hardware lights up later via an app update, no
reflash.

---

## 6. On-boot behaviour (every gate, identical)

- Feature-detect: try OLED I²C init → `has_display`; button code runs regardless (unwired pins
  never fire).
- Init ESP-NOW broadcast peer `FF:FF:FF:FF:FF:FF`; init NimBLE, advertise the service.
- `gate_id = 0` (unassigned), `threshold_cm = 100` (default).
- Emit `HEARTBEAT` (own MAC) over broadcast every ~1 s until assigned, then ~5 s keepalive.
- Begin `TIME_SYNC` participation (§4).

---

## 7. Event frame (FROZEN — 7 bytes, the heart of the contract)

Identical on ESP-NOW broadcast and when relayed verbatim to the app on the Event channel.

```
[0] frame_type   0x01 BEAM_BREAK | 0x02 BEAM_CLEAR | 0x03 BUZZER_FIRED | 0x04 BUTTON_PRESS
[1] gate_id      source gate (0 = unassigned)
[2..5] micros    uint32 LE — capture instant, SHARED gate-network clock (§4)
[6] flags        reserved, 0
```

- **`BEAM_BREAK` / `BEAM_CLEAR`** — both edges are emitted (debounced, signal-confirmed). The
  edge is in `frame_type`. The app ignores `BEAM_CLEAR` until a drill uses it (dwell /
  direction / agility) — no reflash to unlock those.
- **`BUZZER_FIRED`** — emitted when the buzzer actually fires, stamped with the gate `micros`
  at the fire instant. This is the **GO reference for reaction timing**:
  `reaction = BEAM_BREAK(start gate).micros − BUZZER_FIRED.micros`, one clock, no BLE latency
  in the path (≈ ±2–5 ms). Reserved and emitted by firmware now; becomes useful when the
  buzzer is physically wired (PCB respin) — app-only change.
- **`BUTTON_PRESS`** — a physical button edge, so the app can still offer a physical start.
  Just another raw event the app may act on or ignore.
- The gate emits events **forever**. No timeout, no run-end, no mode awareness.

Events are buffered in a **RAM ring queue (~64 events)** and **drained on BLE connect**, and
also notified live while connected. Each event carries its own timestamp, so late delivery
never corrupts data.

---

## 8. Command frames (FROZEN — phone → bridge; targeted ones relayed gate→gate)

Variable length, written with response. Byte 0 = opcode; commands that act on a specific gate
carry a **`target_gate_id`** in byte 1 (`0xFF` = all gates). The bridge executes the command
locally if it is the target and **re-broadcasts** it over ESP-NOW so remote gates self-match.

| Opcode | Name | Layout (after byte 0) | Action |
|---|---|---|---|
| `0x30` | `ASSIGN_IDS` | `count:u8`, then `count × {mac:6, id:1}` | each gate sets its `gate_id` if its MAC matches; bridge re-broadcasts |
| `0x31` | `SET_THRESHOLD` | `target:u8`, `distance_cm:u16` | target gate(s) set RAM `threshold_cm` |
| `0x32` | `BUZZER_FIRE` | `target:u8`, `duration_ms:u16`, `pattern:u8` | target gate drives `BUZZER_PIN`, emits `BUZZER_FIRED` at fire instant |
| `0x33` | `CLEAR_QUEUE` | `target:u8` | target gate(s) empty the RAM event queue (app calls at session start) |
| `0x34` | `PING` | `app_micros:u32` | **connected gate only** (no target) — reply `PING_REPLY` immediately |
| `0x35` | `GET_STATUS` | `target:u8` | target gate(s) reply `STATUS_REPLY` |
| `0x36` | `SET_PARAM` | `target:u8`, `flags:u8`, `param_id:u16`, `value:u32` | target gate(s) set one runtime param (§8.1). `flags` bit0 = **persist** (commit to NVS, applied on future boots); `param_id 0x0000` = **restore defaults** (clears NVS overrides, `value` ignored) |
| `0x37` | `RUN_HINT` | `target:u8`, `armed:u8` | **display-only** (§8.2). Tells target gate(s) a run is `armed=1` / disarmed `=0` so the OLED can mirror a live run. Gate derives **no** timing/validity from it |

`ASSIGN_IDS` needs no `target` byte — the MAC list *is* the targeting. For 2 gates it is
`1 + 1 + 2×7 = 16` bytes (within MTU); larger fleets need MTU negotiation or chunking.

There is **no** `ARM`, `MODE`, `START_SEQUENCE`, or `RESET` — arming, modes, sequences, and
resets are entirely app-side now.

### 8.1 `SET_PARAM` — runtime knobs (FROZEN opcode; the anti-reflash escape hatch)

Every sensor/link constant that today is a compile-time `#define` gets a **param_id** here.
Purpose is narrow and specific: **foreclose the fleet-reflash scenario.** If a field condition
ever needs a different debounce (sun, dust, mounting height, faster/slower athletes), you retune
over the air instead of USB-flashing every sold unit. Reserving the ids is free; wire the ones we
can validate now, reserve the rest so unlocking them later is an app-only change.

**Persistence (the part that actually forecloses reflash):** `SET_PARAM` writes RAM immediately.
With `flags` bit0 set it **also commits to NVS**, and the gate loads NVS overrides at boot on top
of the compile-time defaults. This is what lets a **phone-less standalone unit** be permanently
retuned by connecting a phone **once** — without it, RAM-only means every power cycle reverts to
the compiled default and a truly standalone fleet still needs a reflash to change. NVS writes only
happen on an explicit persist (config is rare — wear is a non-issue); any NVS read error at boot
falls back to the compiled default. `param_id 0x0000` = **restore defaults** wipes the NVS blob.
*(Decision flagged for review: if we accept "a phone is always at the track to set params each
session," persistence can be dropped and `flags` bit0 becomes reserved-must-be-0 — but then bit0
is meaningless forever, since firmware is frozen. Default recommendation: implement persistence.)*

| `param_id` | Name | Unit | Default | Status | Notes / clamp |
|---|---|---|---|---|---|
| `0x0000` | `RESTORE_DEFAULTS` | — | — | **wired (F2)** | clears all NVS overrides; `value` ignored |
| `0x0001` | `BEAM_DEBOUNCE_US` | µs | `15000` | **wired (F2)** | edge debounce (`SENSOR_DEBOUNCE_US`); clamp `1000…200000` |
| `0x0002` | `SENSOR_FRAME_RATE_HZ` | Hz | `250` | reserved | re-inits TF-Luna (`setLunaFrameRate`); clamp to sensor-supported set |
| `0x0003` | `THRESHOLD_CM` | cm | `100` | **wired (F2)** | mirrors `SET_THRESHOLD` (§8); either path sets `threshold_cm`; clamp `10…800` |
| `0x0004` | `STANDALONE_TIMEOUT_MS` | ms | `30000` | **wired (F2)** | standalone armed/running give-up (§12.1); clamp `3000…600000` |
| `0x0005` | `AMP_MIN` | raw | `0` | reserved | TF-Luna min signal amplitude noise-gate (currently unread) |
| `0x0006` | `HEARTBEAT_MS` | ms | `1000` | reserved | election/keepalive cadence |
| `0x0007` | `TIMESYNC_PING_MS` | ms | `1000` | reserved | follower `TIME_SYNC` ping cadence |
| `0x0008` | `EVENT_REBROADCAST_N` | count | `2` | **wired (F2)** | times each **event** frame (`0x01–0x0F` only) is sent, **spaced ~5–10 ms**; loss mitigation for a dropped standalone finish frame (§12.1.2); clamp `1…5` |
| `0x0009` | `SET_NUMBER` | 1–3; 1–8 from g1-a5 / g2-b13 | `1` | **wired (g1)** | radio set → channel `{1→ch1, 2→ch6, 3→ch11}`, then in turn again from Set 4 (`docs/SETS-G1.md`, `docs/MORE-SETS.md`). **Always persisted** — the `persist` flag is ignored for this param, since the value only takes effect at the **next boot** (reboot-to-apply). Clamp `1…3` on write **and** NVS load; from g1-a5 / g2-b7 an out-of-range write is **refused**. Do not send above 3 unless `HEARTBEAT [8]` allows it: older gates turn it into Set 3 |
| `0x000A–0x00FF` | *reserved* | — | — | — | future sensor / link constants |
| `0x0100–0xFFFF` | *reserved* | — | — | — | future / app-experimental |

`STATUS_REPLY` already reports `threshold_cm` and caps; other params are write-mostly (the app
tracks what it set). Unknown `param_id` is a no-op (forward-compat).

**NVS safety (MANDATORY — this is unpatchable firmware, so fallback-on-*error* is not enough):**
- **Clamp on every load path, not just the setter.** Each param is range-clamped when applied from
  a `SET_PARAM` write **and** when loaded from NVS at boot. A structurally-valid but semantically
  garbage persisted value (CRC passes, value is nonsense) fires no error — clamping is the only
  thing that stops it putting the gate out of spec. A bad debounce degrades to a boundary value
  (suboptimal, still functional), never out-of-range. **Clamp-on-write alone does not cover this.**
- **Versioned, self-checked blob.** Params persist as one blob with our own `magic + schema_version
  + CRC`, written only on an explicit `persist`. On boot, any magic/version/CRC mismatch → discard
  the whole blob → compile-time defaults. Don't trust NVS to be ours.
- **Init-error self-heal.** `nvs_flash_init` returning `NO_FREE_PAGES`/`NEW_VERSION_FOUND` →
  `nvs_flash_erase` + reinit; if `nvs_open` still fails → run on defaults. NVS never being available
  must be survivable, not a boot hang.
- **Non-BLE recovery.** Hold a button during boot → `RESTORE_DEFAULTS`. A deployed phone-less unit
  with a bad persisted value must be recoverable without a phone or a reflash. (`RESTORE_DEFAULTS`
  over BLE always works too — param values never break the radio — but the boot escape is the one
  that matters for a no-phone fleet.)

### 8.2 `RUN_HINT` — display-only mirror gate (FROZEN opcode; NON-authoritative)

`RUN_HINT (0x37) {target, armed}` exists for exactly one reason: a display gate's OLED should
mirror a live run **only when a run is actually happening**, not fire a phantom timer every time
someone walks through a gate between reps. The app sends `armed=1` when it arms a run and
`armed=0` when the run ends / is reset; the gate uses it **solely** to enable its OLED mirror.

**This does not give firmware run semantics — and must not.** The gate derives no split, no
validity, no mode, no timeout from `RUN_HINT`. It is the display-layer twin of "the OLED shows
`SYNCING`": a screen state, not authority. The event stream (§7) + the app remain the sole source
of truth; a lost or stale `RUN_HINT` only affects whether a *display* animates, never recorded
data. Concretely the firmware rule is: `armed=1` from a pre-run display state arms the **mirror**
(next beam starts a display-only timer); `armed=0` clears **only** a mirror run, never a physical
`B1`/`B2` standalone run. A gate with no phone never receives it and mirrors nothing — it uses its
buttons. Because it is display-only, this opcode is safe to freeze even though **the one rule** ("firmware
never knows what a run is") stays true for all *data*: `RUN_HINT` is a hint about *pixels*, not runs.

---

## 9. Reply frames (FROZEN — gate → phone, on the Event channel)

**`PING_REPLY` (`0x40`, 9 bytes):**
```
[0] 0x40
[1..4] echoed app_micros (u32 LE)   ← lets the app match request↔reply, compute RTT
[5..8] gate_micros      (u32 LE)    ← bridge's shared-clock micros at reply
```
The app anchors the display offset on the **minimum-RTT** sample (`offset` such that
`phone_ms ≈ gate_us/1000 − offset`), exactly as today's `clockSync.ts`, but keyed off this
reply instead of the Status characteristic.

**`STATUS_REPLY` (`0x41`, 8 bytes):**
```
[0] 0x41
[1] gate_id
[2..3] threshold_cm (u16 LE)
[4] battery_pct     (0xFF = not sensed / n/a)
[5] queue_depth
[6] fw_ver
[7] caps            bit0 has_display, bit1 has_buttons, bit2 buzzer_wired, bit3 time_synced,
                    bits4-6 LOW 3 BITS of the active set (g1+; 0 = Set 8, or firmware
                    without sets, i.e. f2-FROZEN; HEARTBEAT [7] has the whole number), bit7 reboot_pending (persisted SET_NUMBER ≠ active set)
```

---

## 10. Discovery, ID assignment & time sync (link frames)

**`HEARTBEAT` (`0x20`)** — gate → broadcast; bridge relays to app (same-set only, g1-a2+):
```
f2:   [0] 0x20   [1..6] sender MAC (6)                          (7 bytes)
g1+:  [0] 0x20   [1..6] sender MAC (6)   [7] set_number         (8 bytes)
g1-a5, g2-b13: the same, then  [8] highest set_number accepted  (9 bytes; absent = 3)
```
A 7-byte heartbeat (f2-FROZEN) is read as **implicit Set 1**. HEARTBEAT is a **link frame** —
its payload is firmware-internal and may evolve (same rule as TIME_SYNC, §5); this byte is the
membership tag for channel-per-set (SETS-G1 §5a): receivers learn each MAC's set from tagged
heartbeats and **filter every other frame by sender MAC** against that learned membership.
**The event frame (§7) stays byte-identical — the set tag lives in the heartbeat ONLY.** That
is the deliberate line between this design and the rejected group-ID-in-every-frame: frozen
event frame untouched, no group byte on the wire for data, membership applied at the receiver.

The app collects heartbeats (each unique MAC = a discovered gate) and assigns IDs.

**ID assignment flow (RAM-only, fresh each session):**
1. Gates boot `gate_id = 0`, heartbeat their MAC.
2. App (via bridge) sees the set of MACs, decides IDs, sends `ASSIGN_IDS`.
3. Bridge sets its own id and re-broadcasts; remote gates set their id on MAC match.
4. App confirms by observing each gate emit events / `STATUS_REPLY` with its new id (ESP-NOW
   is unacked — re-send `ASSIGN_IDS` until confirmed).

IDs are **not persisted and not self-assigned** — always app-assigned, fresh per session.

**`TIME_SYNC` (`0x21`)** — gate ↔ gate ESP-NOW only, **never relayed to the app**. Carries the
sender's shared-clock estimate; exact payload/algorithm is firmware-internal (the app never
parses it). Only the *type number* is frozen, to keep the namespace disjoint.

---

## 11. Clock model summary

- **Gate-network clock (gates):** maintained via `TIME_SYNC`; all event `micros` on the wire
  are in it. This is the ONE hard dependency for cross-gate math.
- **Display offset (app):** one `PING`/`PING_REPLY` to the bridge maps gate-network µs → the
  phone clock, only so the UI can show a running timer. Re-PING occasionally for phone-clock
  drift. **This offset never affects a recorded interval** — recorded intervals are always
  `event.micros − event.micros` differences in the gate-network clock.
- **Reaction:** `BEAM_BREAK(start).micros − BUZZER_FIRED.micros` (both gate-clock physical
  instants). **Split:** `BEAM_BREAK(g2).micros − BEAM_BREAK(g1).micros`.

### 11.1 Interval math (FROZEN rule — wrap-safe, mandatory in the run engine)

Every interval — split, reaction, dwell — is computed with **signed-32 modular subtraction**,
never a naive subtract. This must live in the engine, not be assumed from the convention note:

```
interval_us = sdiff32(later_micros, earlier_micros)
// sdiff32(a, b): d = (a - b) >>> 0; if (d >= 0x80000000) d -= 0x100000000; return d
```

- The gate-network µs counter is `uint32` and wraps every **~71.6 min**. `sdiff32` returns the
  correct small positive interval **even when `later_micros < earlier_micros` numerically**
  across a wrap, as long as the true interval is < 2³¹ µs (≈ **35.8 min**) — always true for a
  run. Worked: g1 break at `0xFFFFFF00`, g2 break at `0x00000100` → naive `g2 − g1` in JS
  doubles = **−4 294 966 784 (WRONG)**; `sdiff32` = `0x200` = **512 µs (CORRECT)**. The engine
  MUST use `sdiff32` for split **and** reaction, never `a − b`. (This is the bug that only
  surfaces ~71 min into a session — covered here, not left to chance.)
- **Same-gate intervals** are valid with **zero** cross-gate sync — `BEAM_BREAK→BEAM_CLEAR`
  dwell, **and reaction** (the buzzer and the start-gate beam are the *same gate*, so
  `BEAM_BREAK − BUZZER_FIRED` needs no `time_synced`).
- **Cross-gate intervals** (a split across two gates) require **`time_synced`** (§9 caps); the
  engine withholds the number until that bit is set.

---

## 12. APP-OWNED semantics (NOT frozen — here for reference, changes without reflash)

These live in the app and are recorded here only so we agree on the *initial* behaviour. They
are **not** part of the wire contract and may change anytime.

- **Run engine — Mode 1 (gate-to-gate):** first `BEAM_BREAK` on the **start** gate starts the
  run; `BEAM_BREAK` on the other gate finishes it; `BEAM_CLEAR` ignored; the app debounces /
  pairs edges.
- **Timeouts:** *per-mode app config*, not a single hardcoded value. Mode 1 defaults to ~30 s
  (trivially changeable); some future modes have none. **No timeout exists in firmware.**
- **Mode 2 (reaction):** **shelved until the buzzer is physically wired.** Until then it is
  hidden behind a dev flag and clearly labelled unreliable — the phone-beep start is
  contaminated by unmeasurable iOS audio-output jitter (see `docs/LATENCY.md`), so we will not
  show athletes a number we know is wrong. `BUZZER_FIRED` lights it up cleanly post-respin with
  **no reflash**.
- **`BUTTON_PRESS` / `BEAM_CLEAR`:** available raw events; the app uses them when a drill needs
  them, ignores them otherwise.
- All split / lap / drill interpretation is app-side, against the frozen 7-byte event stream.

### 12.1 Standalone consumer (gate-side, no phone required)

A shipped gate MUST time a basic run with **no phone**. This is a small **v2-stream consumer
that lives on the gate** — architecturally identical to the app (it reads the same frozen event
stream), **not** the old v1 machinery. It is deliberately minimal and never changes when app
modes are added (modes are app-side by definition): the gate knows exactly one thing forever —
the basic gate-to-gate split. Because the gate and the app read the **same** stream, they
cannot disagree.

- **Where it runs:** only on gates with a **display + buttons** (feature-detected). A bare gate
  (no OLED/buttons) does nothing standalone; it still **broadcasts its beam events** so a display
  gate can compute the split. Standalone assumes **2 gates** (own + one other).
- **Arming:** a **button press** arms the local consumer. No wire command, no "mode" — just local
  UI state on the gate. (When a phone *is* connected, the same consumer additionally **mirrors** an
  app-driven run — armed by `RUN_HINT` §8.2, not a button — so the OLED shows the live run a coach
  is standing next to. Display-only; the app owns the data.)
- **Run logic (no `gate_id` needed):** standalone gates are never `ASSIGN_IDS`'d, so ids stay 0.
  The consumer keys on **origin, not id**: its **own** locally-detected edge vs an edge **received
  over ESP-NOW** (distinct code paths). After arming, the first break (either source) **starts**;
  the first break from the *other* source **finishes**. Direction-agnostic.
- **Split:** `interval = sdiff32(finish.micros, start.micros)` — one subtraction, both timestamps
  already in the shared gate-network clock (§4, §11.1). Requires `time_synced`; until the gate has
  converged it shows **"SYNCING"**, never a wrong number. The master is always synced; a follower
  is ready once its first good `TIME_SYNC` lands (seconds after boot).
- **Display + local timeout:** live elapsed timer while running, split/total on finish, on the
  OLED. A **local display timeout** (~30 s armed-without-finish → idle) lives in this consumer.
  This does **not** contradict "no timeouts in firmware" (§12) — that rule constrains the *event
  stream / emitter* (edges forever, no run-end); a local display is free to time out, exactly like
  the app's per-mode timeouts.
- **Every gate broadcasts its own beam events** (not only relays received ones), so other gates'
  standalone consumers — and the bridge's BLE relay — all see them. Frame format unchanged; this
  is simply the broadcast model of §7 made uniform across gates.

#### 12.1.1 State machine (the whole of standalone behaviour — nothing more)

Six states. All interval math is `sdiff32` (§11.1) — **including the live elapsed timer**, never
a naive `now − start`.

| State | OLED | Beam edges | Button | Exit |
|---|---|---|---|---|
| `NO_GATE` | `NO GATE — CHECK 2ND` | ignored | ignored | → `SYNCING` as soon as *any* other gate's heartbeat is heard |
| `SYNCING` | `SYNCING` | ignored | ignored | → `READY` when peer heard **and** `time_synced`; → `NO_GATE` if no peer heartbeat for ~5 s |
| `READY` | `READY ·` | ignored (no phantom runs) | → `ARMED` | → `NO_GATE`/`SYNCING` if peer/sync lost |
| `ARMED` | `ARMED ·` | first break (either source) → `RUNNING`, latch start source + start `micros` | → `READY` (cancel) | on first break |
| `RUNNING` | live `sdiff32(now,start)` counting up | break from **other** source → `RESULT`; break from **same** source ignored | → `READY` (cancel) | finish edge, timeout, or cancel |
| `RESULT` | split, e.g. `3.271` | ignored (walking back through a gate does **not** start a run) | → `ARMED` (new run) | button |
| *(timeout)* | `— —` ~2 s, then `READY` | — | — | auto → `READY` |

- **`READY` requires a peer, not just sync.** A lone gate (master *or* follower) cannot produce a
  gate-to-gate split, so the display distinguishes two pre-run conditions a coach must act on
  differently: **`NO GATE`** (no other gate's heartbeat for ~5 s → *go check the second gate's
  battery/power*) vs **`SYNCING`** (peer heard, shared clock not yet converged → *wait a moment*).
  The master is clock-synced at boot (offset 0) but still shows `NO GATE` until it hears the second
  gate. Recovery is automatic: a heartbeat pulls `NO_GATE → SYNCING`, convergence pulls
  `SYNCING → READY`. (Peer-present is tracked off the same heartbeat `noteMac` the election uses.)
- **Loss of sync** (`time_synced` → false, a follower that hasn't re-heard the master): new runs
  are blocked — `ARMED`/`RUNNING` fall back to `SYNCING`. A `RUNNING` run whose **start** was
  already stamped in a synced clock still finishes correctly (both stamps are in the same clock).

#### 12.1.2 Failure modes (decide these here, not at the track)

| Case | Behaviour |
|---|---|
| **Break, no matching finish edge** | `RUNNING` runs the live timer until `STANDALONE_TIMEOUT_MS` (default **30 s**, tunable via `SET_PARAM 0x0004`). On expiry → show `— —` ~2 s → `READY`. No number is shown; a stale arm never silently persists. |
| **Second break at the same gate mid-run** | Ignored. Finish must come from the *other* source (origin-keyed, §12.1); a same-source re-trigger (arm swing, re-entry, sensor chatter past debounce) does not re-start or re-stamp. Live timer keeps running. |
| **Athlete walks back through the finish gate after a run** | Ignored. After finish the consumer is in `RESULT` — **disarmed**. No edge starts a run without an explicit button re-arm. Prevents phantom runs from an athlete clearing the lane. |
| **`micros` wrap lands mid-run** | Correct, unconditionally, for any true interval < ~35.8 min (§11.1). The finish stamp having wrapped past 0 still yields the right small positive split via `sdiff32`; the live `RUNNING` timer uses `sdiff32(now,start)` so it never flashes a garbage value at the wrap instant. The `TIME_SYNC` offset add is done mod-2³². |
| **Cold boot before `time_synced`** | On boot: `SYNCING` (has_display gate shows the word `SYNCING`; the boot build marker may flash first). **Master**: synced immediately (offset 0) → `READY` at once. **Follower**: `SYNCING` until its first good `TIME_SYNC` lands (seconds); a button in `SYNCING` is ignored, so you can never arm a run the gate can't time. ids are 0 (RAM), threshold/params at default+NVS overrides, election re-runs. |
| **Dropped finish frame over ESP-NOW** (real write-once risk) | The finishing gate's edge is broadcast, then **retransmitted** `EVENT_REBROADCAST_N` times (`SET_PARAM 0x0008`, **default 2**). Two facts make this actually work: copies are **spaced ~5–10 ms** (ESP-NOW loss is bursty — two frames 200 µs apart die in the same coex/channel-busy window; spacing decorrelates them), and rebroadcast is **scoped to event frames `0x01–0x0F` only** (heartbeats/TIME_SYNC are already periodic + self-healing, so doubling them only adds queue pressure). The receiver dedupes by `(type,gate_id,micros)`, so extra copies are free of double-counting. Tunable in case congestion ever appears. |
| **Near-simultaneous edges from both sources** | First edge processed = start, second = finish, direction-agnostic → a near-zero split. **Firmware/standalone: accept** — the OLED is ephemeral (nothing recorded), so showing an obviously-wrong `00.00x` beats a hidden rejection that looks identical to a dropped frame. **App (app-owned, §12): a plausibility floor** — a split below a physically-impossible threshold (~50–100 ms; no real gate-to-gate run is sub-100 ms) is **display-only, never written as a PB-eligible result**, so a double-trigger artifact can't become a permanent bogus PB. The two surfaces differ on purpose: ephemeral truth on the gate, no persisted junk in history. |

---

## 13. Phased migration & legacy coexistence (Q2 — working timer must not go dark)

The transition firmware **dual-emits**:
- **Legacy v1** — `STATE/GO/SPLIT/FINISH/NOTICE` (`0x10–0x15,0x1E`) on `Event 0003`, plus
  `LastResult 0004` / `Status 0005`, plus opcodes `0x01–0x06` on `Command 0002`. The current
  app pipeline keeps working unchanged.
- **v2 raw** — the new frame-type space on the **same** `Command 0002` / `Event 0003` (number
  spaces are disjoint, §5) plus ESP-NOW broadcast.

The app runs the **old pipeline by default** and the **new raw pipeline behind a dev flag**,
consuming the *same physical events* so they can be compared live. After the acceptance test
(§14) passes, a later firmware **drops** the legacy emit, `0004`/`0005`, and opcodes
`0x01–0x06`; `PROTO_VER` becomes **2** only and we are at the clean end-state GATT (§3).

> Legacy reserved numbers (do not reuse in v2): commands `0x01–0x06`; events `0x10–0x15,0x1E`.

---

## 14. Cutover acceptance test (the green light)

Before deleting the old gate-side path, run **both** pipelines against the **same** physical
events and confirm the new raw-event splits agree with the old gate-computed splits within
**≈ ±4–5 ms** (the band is dominated by TF-Luna 250 Hz frame quantization, not the protocol).
Use the **ball-drop rig** for repeatable edges. That agreement — not a vibe — is the signal to
cut over.

---

## 15. Pin map (locked) & peripherals

- **TF-Luna LiDAR:** UART `Serial2`, `IO16` RX / `IO17` TX (250 Hz).
- **OLED (SH1106, I²C):** existing pins (`SDA 21 / SCL 22`). Feature-detected; **status only**
  (`gate_id`, link, battery) — **never** splits, the gate computes nothing.
- **Buttons:** existing GPIO (`BUTTON1 = 15`, `BUTTON2 = 4`); a press emits `BUTTON_PRESS`
  (`0x04`); unwired pins never fire.
- **`BUZZER_PIN = GPIO 25`** — declared now, physically wired at the PCB respin. Output-safe,
  no strapping baggage, DAC-capable for direct tone.
- **Battery:** **confirmed — no battery-sense hardware** on the board (and none planned).
  `STATUS_REPLY.battery_pct` stays `0xFF` (reserved, **not** dropped — a later board respin can
  light it up with no contract change).
- **Radio (MUST — non-optional, firmware invariant):** every gate MUST call
  `WiFi.setSleep(false)` (disable STA modem-sleep) at boot, and MUST keep it disabled. Default
  modem-sleep parks the radio between the gate's *own* transmissions, so **all unsolicited
  ESP-NOW RX is silently dropped** — heartbeats, `TIME_SYNC`, relayed events — and only
  transactional request/reply survives. This is invisible: sends still report success, the gate
  just never hears anything, so election never fires and the gate network never forms. (It is
  exactly why v1's transactional unicast worked and v2's passive broadcast did not.) All gates
  MUST also pin one shared WiFi channel (`esp_wifi_set_channel(ch, WIFI_SECOND_CHAN_NONE)` +
  `peer.channel = ch`), **re-asserted after BLE init** on the bridge (coex can re-enable
  power-save). A rewrite that drops either silently breaks the entire gate network with no error
  — treat both as load-bearing as the shared-clock invariant (§4).
- **Power / decoupling (respin — required):** brownouts (`E BOD: Brownout detector was
  triggered`) recur under v2 radio duty on the current build, worse on marginal USB/cable.
  Add bulk + local decoupling at the PCB respin — e.g. a **~470 µF** electrolytic on the 3V3
  rail plus a **100 nF** ceramic right at the ESP32 `3V3`/`EN` pins — to absorb Wi-Fi/BLE TX
  current spikes. Firmware mitigations (TIME_SYNC ping at **1 s**, heartbeat 5 s post-assign)
  cut the duty but are not a substitute for the cap.

---

## 16. Firmware logistics

- Single **symmetric** binary, one source of truth at **`firmware/` in the repo**. Flash from
  there going forward (not the OneDrive folder); delete the scattered copies.
- **Gate-2 live source (verified):** `firmware/gate2_no_ota/gate2_no_ota.ino` — newest by mtime
  (2026-06-13 01:07), **byte-identical** to `Downloads/gate2_no_ota/` (md5 `7d218143…`), already
  OTA-free, and its ESP-NOW peer (`gate1MAC B4:BF:E9:32:DA:64`) pairs with `gate1_ble`'s
  `gate2MAC` — i.e. it is the matching half of the live pair. Older/larger strays
  (`Downloads/gate2/gate2.ino` 8052 B, `gate267*`) are superseded. **The symmetric-binary merge
  is still gated on Louis's explicit OK that this is what's physically flashed on gate 2.**
- **OTA removed** (ElegantOTA + its WiFi/partition scaffolding). A firmware bug fix = USB cable.
- BLE connection-interval request (deferred ~15 ms, Apple-safe) from the prior work is retained
  — it tightens the app↔bridge `PING` RTT, hence the display offset, nothing more.

---

## 17. Versioning

`proto_ver` / `fw_ver` reported in `STATUS_REPLY` (and legacy `Status` during transition).
End-state `PROTO_VER = 2`. Bump on any frozen-layout change. The app refuses to interpret an
unknown `proto_ver`.

Builds: `fw_ver 2` = `gate-f2-FROZEN-2026-07-21` (single-set, ch1). `fw_ver 3` = g1
(channel-per-set, `docs/SETS-G1.md`). `proto_ver` stays **2** for g1 — no frame format changed;
g1 only wires reserved space (param `0x0009`, caps bits 4–7).

---

## 18. F2 freeze checklist — ✅ CLEARED 2026-07-21

> **Status: PASSED on hardware, both gates. Frozen build = `gate-f2-FROZEN-2026-07-21`.**
> The single symmetric `firmware/gate/gate.ino` is the write-once binary. Firmware freezes into
> sold units (USB-only updates), so this checklist was the real gate. Two accepted residuals are
> recorded honestly at the bottom — they are **hardware**, not firmware, items.

**Functional**
- [x] One binary flashes and runs on **both** physical gates (feature-detect: OLED present on
      gate 1, absent on gate 2); either gate can be the BLE bridge.
- [x] Lowest-MAC election settles within a couple seconds of both powering; gate 2 (`30:76…`)
      takes master, gate 1 follower — roles correct.
- [x] Radio invariants present: `WiFi.setSleep(false)` + pinned channel, re-asserted after BLE
      init (§15). *(F1 proved omitting these silently kills the gate network.)*
- [x] App v2 Timer: bring-up → arm → time → save, across a full session.
- [x] Standalone (no phone): button arms; split shown on OLED; `SYNCING` until time-synced;
      local display timeout resets a stale arm. **Both** Mode 1 (B1) and Mode 2 (B2 hold/release).
- [x] Standalone failure modes (§12.1.2) behave as specified: no-finish timeout, same-source
      re-break ignored, walk-back does not re-run, cold-boot `SYNCING`/`NO GATE` gate.
- [x] `RUN_HINT` (§8.2) mirror guard: OLED mirrors an app-armed run and stays quiet for stray
      beams between reps.
- [x] `SET_PARAM` (§8.1): `BEAM_DEBOUNCE_US` round-trips; `persist` survives a power cycle;
      `RESTORE_DEFAULTS` clears NVS; out-of-range clamps (never bricks).

**Correctness**
- [x] Ball-drop agreement ≤ ±4–5 ms via **both** the app **and** the standalone consumer.
- [x] **Wrap boundary:** both gates left powered past ~71 min and a rep run across the boundary —
      split correct. The one *guaranteed* time bomb on an always-on unit, tested rather than assumed.

**Stability (the write-once threat — standalone units are unwatched)**
- [x] **No unexplained resets across a full rep session** with serial attached and scrollback
      intact: no `rst:` line, no reboot header, no brownout string. The single early reset seen
      during F1 did **not** recur. *(See residual 1 — the root cause was never confirmed.)*
- [x] Long-idle soak (hours powered, no runs) with no reset and no RX degradation.

**Hygiene / provenance**
- [x] v1 fully deleted (STATE/GO/SPLIT/FINISH, `0004`/`0005`, opcodes `0x01–0x06`, the ESP-NOW
      `GateData` path, Mode 1/2 state machines); `PROTO_VER 1` gone, `fw_ver = 2`.
- [x] Boot build marker present (`FW_BUILD` + `__DATE__`/`__TIME__`) — **permanent**, it is the
      manufacturing/field build check.
- [x] Every gate broadcasts its own beam events (uniform, for other gates' standalone consumers).
- [x] Debug tracing stripped (`[sa]` state trace); boot marker, election role, `[param]` config
      confirmations and error paths deliberately retained as field diagnostics.

### Accepted residuals at freeze (hardware, tracked — not firmware blockers)

1. **The single early reset was never root-caused.** It was observed once, early, and never
   recurred — including across the full serial soak above. Prior F1 resets on this hardware were
   `POWERON_RESET` on marginal USB cables, i.e. a **power-delivery** class, which is definitionally
   not a firmware fault and which no amount of firmware soak can reproduce or fix. Accepted on that
   basis. **What would reopen it:** any `SW_CPU_RESET`, `Guru Meditation`, `LoadProhibited`, or a
   watchdog (`TG0WDT`/`RTCWDT`) reset in the field — those are firmware and would justify a reflash.
   The boot marker + the ESP32 bootloader's own `rst:` line make this diagnosable over USB without
   any firmware change.
2. **Decoupling caps are still pending on the PCB respin** (§15: ~470 µF bulk + 100 nF at
   `3V3`/`EN`). `setSleep(false)` raises steady-state draw, so power margin must be real rather
   than marginal-USB luck. This is the mitigation for residual 1's class and is a **board** change,
   not a firmware one — it does not gate the firmware freeze.

---

## 19. g2 additions (v3 board) — additive only

Firmware `gate-g2` (`fw_ver` 4, 5 from b14, 6 from b15, 7 from b16; `proto_ver` stays 2). **No existing frame changes layout or
meaning.** Everything below is either a new type byte (ignored by a3 firmware's
`default: break` and by the pre-g2 app parser, which returns null for unknown types) or bytes
appended after a frame's frozen length (the app parser checks *minimum* lengths). Proven against
the real old parser by `scripts/verify-v2frames.mjs`.

**Hardware revision.** NVS namespace `hw`, key `rev`, default **2** (every pre-v3 unit). Set once
at flashing over USB serial: `HWREV 3` (saves and reboots), read with `HWREV?`. Not part of the
`SET_PARAM` blob and not cleared by `RESTORE_DEFAULTS`. GPIO34 is never used to detect the board
(it floats on v2). Rev 2 never touches GPIO13 or GPIO34; rev 3 never touches GPIO25.

**Rev 3 pins (§15 amended for v3):** buzzer **GPIO13** (active HIGH, low-side MOSFET, external
pulldown; a passive buzzer, driven only by LEDC PWM at 2000 Hz, never DC); battery sense **GPIO34** (ADC1, 220k/220k + 100 nF,
pin = cell / 2). GPIO25 is unconnected on v3. There is no charge-detect signal.

**`STATUS_REPLY` (0x41) tail**, 11 bytes total on g2:
```
[0..7] unchanged (§9). On rev 3: [4] battery_pct (0-100), caps bit2 buzzer_wired = 1.
[8]  hw_rev
[9]  caps2   bit0 BATTERY, bit1 BUZZER, bit2 LUNA_LOWPOWER, bit3 START_SIGNAL, bit4 ARM,
             bit5 RANGE_PREVIEW, bit6 TIMING_ACK (b5)
[10] flags   (as GATE_INFO [8])
```
A g2 bridge relays a partner's status whole; an a3 bridge relays 8 bytes, which the app reads as
"no capabilities".

**`GATE_INFO` (0x22, link, 10 bytes, version 1)**: every 2 s and on any flag change (+1 repeat),
broadcast gate to gate and relayed by the bridge to the app:
```
[0] 0x22 [1] ver=1 [2] gate_id [3] hw_rev [4] caps2 [5] battery_pct (0xFF none)
[6..7] battery mV (u16 LE, 0 none) [8] flags [9] fw_ver
flags: bit0 LOW_BATT, bit1 PHONE (connected here), bit2 APP_ARMED, bit3 LEGACY_APP (a phone
       here has never sent ARM), bit4 SA_ACTIVE (standalone/mirror armed or running, or a start
       signal pending), bit5 LUNA_LOW (power saving now), bit6 BUZZER_ON, bit7 LUNA_WAKING
       (not in power saving, but 250 Hz not confirmed: waking, or measured slow or silent)
```
Receivers key it by the radio sender (membership front door, SETS-G1 §5b). A later version may
append; receivers read the v1 fields from a longer frame.

**Commands:**

| Op | Name | Payload | Behaviour |
|---|---|---|---|
| `0x38` | `ARM` | `armed:u8` | **Bridge only, not relayed.** A rep or set has been started in the app and has not ended (the app arms on start, disarms on finish or cancel; an open screen with nothing started is not armed). The app holds a beam-started rep until every g2 gate it uses has proved its sensor is at 250 Hz (see gate-g2-b5 below); a rest rep, whose start is the tap, starts at once. Partners learn it from the bridge's `GATE_INFO`, which expires with the bridge's liveness. Expires on the gate after 90 s without a refresh (the app refreshes every 30 s). |
| `0x39` | `BEEP` | `target:u8, pattern:u8` | Feedback pattern (1 armed, 2 finish, 3 error, 4 power-on, 0 = drop a finish beep still waiting); obeys `BUZZER_ENABLE`. Relayed. Finish plays 1 s after the last crossing that gate saw, or at once if that is already past; a second copy within 1.5 s is ignored (b7). b8, rev 3: `5` + `finish_us:u32` plays the finish beep 1 s after that shared-clock instant, once per instant; `7` = report every sound; `16 + event` + `sound:u32` = play that sound now, unsaved (refused while timing). |
| `0x3A` | `START_SIGNAL` | `target:u8, min_ms:u16, max_ms:u16` | "Set" tone, random wait in [min, max], "go" tone; `BUZZER_FIRED` stamped at the go onset with **flags bit0 = 1**. `max_ms` 0 cancels. Always sounds. Relayed. Rev 3 only. |

**`SET_PARAM` additions** (own NVS namespace `eqx`; the a3 blob is untouched):
`0x000A BUZZER_ENABLE` (0/1, default 1), `0x000B OLED_DIM_S` (default 60, 0 = never),
`0x000C OLED_OFF_S` (default 300, 0 = never), `0x000D AUTO_OFF_MIN` (default 0 = never; deep
sleep, B1 wakes).

**TF-Luna rate policy.** Boot: power saving off, then 250 Hz (`5A 06 03 FA 00 5D`), each
confirmed by its echo. Never `5A 04 11 69` (save settings). Power saving (`5A 06 35 0A 00 9F`,
10 Hz) only when **all** of these hold:
- nothing is timing on this gate or any live partner (`APP_ARMED`, `SA_ACTIVE`);
- no phone that has never sent `ARM` is connected anywhere in the set;
- every live same-set partner has sent `GATE_INFO` within 6 s (an a3 partner never does, so a
  mixed pair stays at 250 Hz);
- all of the above has held for 10 s.

Leaving power saving: `5A 06 35 00 00 95`, then 250 Hz again. A failed exit retries until it
lands; a failed entry stays at full rate (three failures in a row disable power saving until
reboot). The time from power-saving-off to 25 consecutive frames under 6 ms apart is logged and
reported by `LOOPSTAT`.

**Radio:** `WiFi.setSleep(false)` (§15) is unchanged. Modem sleep stays off.

**Display:** any button press, beam edge, standalone state change (including a result) or ARM
wakes the OLED at once, before anything is drawn. It never dims or blanks while anything is
timing, and auto-off never fires then.

**Partitions:** Minimal SPIFFS (`firmware/gate-g2/partitions.csv`: two 1.9 MB app slots for a
later OTA, 128 KB SPIFFS). NVS and otadata are at the default table's offsets, so the hardware
revision and every setting survive the switch unless the upload erases flash. The sketch refuses
to compile unless Tools > Partition Scheme is also Minimal SPIFFS (it sets the size check).

**gate-g2-b2 and b3: no new frames.** b2 changes behaviour behind the same messages: up to 12 phone
commands are queued instead of one, the clock window moves to its best sample, a restarted master is
adopted at once, and the display is sent in pieces so a redraw cannot delay a beam stamp. b3 adds
serial bring-up tests (`V3-BRING-UP.md`) and a battery calibration in NVS `hw`/`bcal`, which
RESTORE_DEFAULTS leaves alone. See `BUG-AUDIT.md`.

**gate-g2-b4 and gate-g1-a4: no new frames.** Both now take a `TIME_SYNC` reply only from the elected
time master. A spare gate that has just started believes it is the master, and used to be able to answer.
a4 is a3 plus the timing and reliability fixes (`GATE-G1-A4.md` on `fix/gate-g1-a4`). It still reports
`fw_ver` 3.

**gate-g2-b16-update: updates from the phone, and sets 1 to 8.** `fw_ver` **7**. b15 plus b13's set numbers.
- A new characteristic takes updates: section 20. Nothing that existed changes.
- `GATE_INFO [10] flags2`: bit2 `CAN_UPDATE`, always set; bit3 `UPDATING`, while updating or on trial.
- While `UPDATING` the gate also sets `LUNA_WAKING`, sends no beam events, and ignores `ARM` 1, `RUN_HINT` 1, a start and
  `BUZZER_FIRE`. Older apps and g2 partners already hold a run until `LUNA_WAKING` clears. An a3 partner does not know:
  a run it starts alone gets no finish and times out. Nor does a `gate-g1` say that it is armed,
  so an update is not refused because of a run armed with a `gate-g1`'s own button.
- Serial: `UPDATE?`.

**gate-g2-b15-starts: the app decides the beeps of a start.** `fw_ver` **6**. Built on b14; no 8 sets either. A new
kind of start needs only an app that sends a different list. Everything b14 and older apps send works as before.
- `START_BEEPS` (0x3C): `[1] target [2] seq [3] number of steps`, then the steps, up to 12. One step is:
  - `u8`: bits 0-5 one of the gate's nine sounds, or 63 = the sound follows; bit 6 random wait; bit 7 this is GO.
  - `u16` the wait before it in ms, from the end of the beep before (the first: from the command). If random, a
    second `u16`, the longest wait; the gate picks.
  - if 63, `u32` the sound: packed as in `SET_PARAM 0x0010`, and bits 25-26 loudness (0 quiet, 1 medium, 2 loud).
- GO is the last step and only the last. Otherwise, or if anything is out of range or cut short, nothing is played.
  The app finds out because no beep is reported.
- Copies, `seq`, cancel (`START_SIGNAL` with `max` 0) and a phone that leaves: as in b14.
- `BUZZER_FIRED` flags bits 4-7: the step, from 1. 0 when the start came as a `START_SIGNAL`. Bits 0-2 as in b14.
- Sent inside `SET_PARAM` param **`0x00FE`**: like `0x00FF`, but the gate with the phone passes it on as it came.
  Every build back to a3 does that, so a new command reaches the gate that knows it through any older one. New
  commands go this way. (b14 drops an unknown command out of `0x00FF`.)
- Length: b15 takes and passes on 64 bytes, a3 to b14 only 32. Three random steps are 24 with the wrapper.

**gate-g2-b14-mode2: the whole start from the phone.** `fw_ver` **5**. That is how the app knows; all eight `caps2`
bits are taken. Built on b12. It does not contain the 8-set build (b13).
- `START_SIGNAL` (0x3A), 11 bytes: `[2..3] min [4..5] max` "set" to go, `[6..7]` ms to "on your marks", `[8..9]` ms
  from there to "set", `[10] seq`. Each wait counts from the end of the beep before it; the gate picks the last one.
  The app sends three copies; the same `seq` within 3 s is a copy. 6 bytes still means "set" at once. `max` 0 cancels.
- `SET_PARAM` with param `0x00FF`: the bytes from `[5]` are a command to run. An a3 gate holding the phone drops
  commands it does not know but relays any `SET_PARAM` whole, so the app always sends `START_SIGNAL` this way.
- `BUZZER_FIRED` flags: bit0 go (as before), bit1 "on your marks", bit2 "set". Sent as each beep starts.
- `GATE_RUN` (0x05), a 7-byte event: this gate's own run. `[6]` 1 = button 1 has armed, 2 = button 2 released, with
  `micros` = the exact go its display counts from, 0 = cancelled or timed out. Nothing for a finished run (the beams
  say it) or for a run the phone armed. `BUTTON_PRESS` is unchanged and still the same for both buttons.
- The countdown stops if the phone that asked for it disconnects. Through an a3 gate it cannot: a3 does not say so.
  The buttons start nothing during a countdown.
- A ninth sound: event 8, "on your marks", `SET_PARAM 0x0018`, `BEEP 24`, stored in NVS `eqx`/`snd2`. `snd` keeps
  the first eight, so an older build still reads its own. "On your marks" and "set" are 25% duty; go is 50% and its
  default is now 800 ms (was 300). A go saved before b14 as 300 ms / 2000 Hz / 1 is taken as the old default.

**gate-g2-b8-beepset: the finish beep on both gates, and sounds set from the app.** Rev 3 only; capability `caps2` bit7
`BEEP_CONFIG`. A rev 2 board sends the same 11-byte `GATE_INFO` as before and ignores all of this.
- Every sound is quiet (10% duty) except button 2 released and the start signal's set and go (50%). Not settable.
- Eight events: 0 power-on, 1 armed, 2 button 2 released, 3 finish, 4 timeout, 5 low battery, 6 set, 7 go. A sound is
  one u32: hz (1000-4000) in bits 0-11, ms (30-1000) in 12-21, count (1-5) in 22-24.
- Write: `SET_PARAM 0x0010 + event`, value 0 = default. Refused while anything is timing (saving writes flash).
  Stored in NVS `eqx`/`snd`; Restore defaults clears them.
- Read: rev 3 `GATE_INFO` is 16 bytes, `[11] event [12..15] sound`, taking turns, and at once after a write. 16 is
  the most an older bridge passes on.
- Finish on both gates: after a B1/B2 run the gate with the result sends `BEEP 5` to its partner, three copies from
  100 ms after the finish. For an app run the app sends it to both. A b7 app still sounds only the finish gate.
- The start signal's wait counts from the end of the last "set" beep. `BUZZER_FIRED` is stamped at the first "go".

**gate-g2-b7-beeps: quiet beeps, a "go" for button 2, and a late finish beep.** Still 2000 Hz. Quiet is 10% PWM
duty, loud is 50%, and every step sets its own duty. Quiet: power-on (60 ms) and armed (80 ms; for button 2, when
it says RELEASE TO START). Loud: button 2 released (300 ms), finish (two), low battery (three), error (400 ms), and
the start signal. Nothing sounds at a crossing. A gate's own B1/B2 run beeps on the gate that shows the result, 1 s
after the finish. For an app rep the app sends `BEEP` 1 to the start gate once armed, and `BEEP` 2 (twice, unacked
link) to the gate that finished once the run is saved. The gate drops a waiting finish beep on any new arm, on
either gate or in the app, and on `BEEP` 0, which the app sends when a run is discarded. The app sends no `BEEP` to
a gate without the BUZZER capability bit.

**gate-g2-b6: every tone is 2000 Hz.** No new frames. Sounds differ by rhythm: armed one short, finish two,
low battery three, error one long; "set" is 100 ms (was 250) and "go" 300 ms. The random wait still starts
when "set" ends.

**gate-g2-b5: never armed on a slow sensor.** No new frames.
- `GATE_INFO` `[10]` **bit1 `TIMING`**: this gate knows a run is armed or running, here or on a partner, so its
  sensor will not slow down. `caps2` bit6 `TIMING_ACK` says the bit is reported. It changes, and so is sent,
  as soon as the gate hears of the rep.
- `LUNA_WAKING` now means "not in power saving, but not confirmed at 250 Hz": also set until 25 fast frames
  have been seen after power-up, and after two seconds under 200 frames/s, or silence.
- **A sensor is proved ready** when its gate's `GATE_INFO` is under 6 s old, has neither `LUNA_LOW` nor
  `LUNA_WAKING`, and has `TIMING` if the gate reports it. The app arms only on that proof, from every g2 gate
  the rep uses. After 2.5 s without it, nothing is armed and the coach gets a message with Try again.
- A rest rep starts on the tap, so it cannot wait. It is stopped after the same 2.5 s.
- B1 goes to a new state, `STARTING`, and to `ACTIVATED` on the same proof, with no time limit. It goes
  back to `STARTING` if a sensor slows while armed. `SA_ACTIVE` is set during `STARTING`; that is what wakes
  the partner. A live partner that sends no `GATE_INFO` for 8 s is older firmware and holds nothing.

**gate-g2-b1: live distance preview and the blocked flag.**
- `caps2` bit5 `RANGE_PREVIEW`.
- `PREVIEW` (`0x3B`, `target:u8, on:u8`, relayed): the gate sends `DIST` frames until 5 s after the
  last refresh (the app refreshes every 2 s). Refused, and ended at once, whenever anything is
  timing (`timingActive`, ARM included).
- `DIST` (`0x23`, link, 7 bytes): `[1] gate_id [2..3] distance cm (0 = nothing in range — the
  sensor outputs 0 below strength 100) [4..5] strength (65535 = overexposed) [6] bit0
  WOULD_TRIGGER (the detection rule at the gate's cutoff), bit1 BLOCKED`. At most 10 a second: one
  per sensor frame at the 10 Hz power-saving rate, one per 100 ms at 250 Hz. Relayed by a g2 bridge;
  an a3 bridge drops it.
- `GATE_INFO` gains `[10] flags2`, bit0 `BLOCKED`: the beam has read broken for 3 s with no clear.
  Version stays 1 (an append). Derived from the detection state, so it works at 10 Hz. It changes
  nothing about timing and clears with the next clear.
- Detection itself is unchanged: `0 < distance <= cutoff`.

---

## 20. Updates from the phone (gate-g2-b16 on)

Code: `firmware/gate-g2/gate_update.h`. A working sender: `firmware/tools/gate_update.py`. Plan and reasons: `OTA-PLAN.md`.

**Characteristic `7E5D0006-9A1B-4C2D-8E3F-1A2B3C4D5E6F`**, WRITE, WRITE WITHOUT RESPONSE, NOTIFY. Only the connected gate
takes these, and it never passes them on: each gate is connected to in turn. An iPhone that knew the gate before b16
may need Bluetooth switched off and on to see it (to be checked on a phone).

The phone writes:
```
BEGIN   [0] 0x01 [1] bit0 "charged", confirmed by the coach [2..77] description [78..141] signature   (142 bytes)
DATA    [0] 0x02 [1..4] position (u32 LE) [5..] bytes              without response; 252 bytes at most in all
FINISH  [0] 0x03
CANCEL  [0] 0x04
GO_BACK [0] 0x05     switch to the version in the other half
ASK     [0] 0x06
```
The gate answers every one but DATA, and DATA every 2 KB written, with one frame:
```
[0] 0x81 [1] state [2] why [3..6] next byte wanted [7..10] size                                       (11 bytes)
[11] last result [12] health bits, if it went back [13] bit0 there is a previous version, bit1 running
     from the second half [14] fw_ver [15..46] build name, zero filled              (47 bytes, except progress)
```
- `state`: 0 idle, 1 receiving, 2 restarting, 3 new version on trial.
- `why`: 0 ok, 1 something is timing, 2 battery under 30%, 3 no battery reading (send BEGIN with bit0 once the coach
  confirms), 4 on trial or restarting, 5 bad request, 6 other board, 7 too big, 8 signature, 9 flash, 10 a block was
  lost (send on from `next`), 11 not all arrived, 12 damaged, 13 cancelled, 14 quiet for 2 minutes, 15 no previous version.
- `last result`: 0 none, 1 accepted, 2 went back by itself, 3 went back by hand. Health bits: 1 settings, 2 sensor,
  4 radio, 8 Bluetooth, 0x80 restarted or hung.

**Description, 76 bytes:** `"EQU1"`, board (2 = gate-g2), fw_ver, two zeros, size u32 LE, SHA-256 of the program,
build name (32, zero filled). **Signature:** ECDSA P-256 over the SHA-256 of those 76 bytes, r then s, 32 bytes each.
**File `.eqfw`:** `"EQFW0001"`, description, signature, program. Made by `scripts/gate-sign.mjs`.

**Sending.** BEGIN, wait for state 1, then DATA from `next`, in order, never more than 6000 bytes past the last `next`
heard. Nothing heard for 3 s: ASK, and go on from `next`. After a lost link: connect, send the same BEGIN, go on from
`next`. At the end FINISH; state 2 means it has been checked and the gate restarts within a second.

Send BEGIN once per connection and wait 30 s for the answer. An answer does not say which question it is for, so after
a repeat a late refusal can be taken for the answer about the next file.

**Trial.** The new version is accepted after 30 s if the settings read the same as before, the sensor is at full speed
(if it was before), a radio frame has gone out and Bluetooth is advertising. Not by 60 s, or hung for 90 s, or
restarted for any reason before it is accepted: the old version runs again, and says so.

**Rules for later versions.** The record in NVS `upd`/`rec` and the meaning of saved settings never change, because the
old version must still read them. `flags2`, `why` and `result` only gain values. The partition layout and bootloader
cannot change this way.
