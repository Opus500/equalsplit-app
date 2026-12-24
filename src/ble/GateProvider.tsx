// Owns the single BLE connection to the start gate and exposes it via useGate().
// Lives at the app root so the connection + event stream persist across screens.
// Screens subscribe to parsed events; the provider holds connection + gate status.

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { PermissionsAndroid, Platform } from 'react-native';
import type { Device, Subscription } from 'react-native-ble-plx';

import { getSetting, setSetting } from '../db/database';
import {
  connect,
  heldGateConnections,
  manager,
  monitorEvents,
  monitorStatus,
  onBleStateChange,
  readLastResult,
  readStatus,
  scanForGate,
  sendCommand,
  stopScan,
} from './bleClient';
import { Op, Evt, GateState } from './constants';
import { parseEvent, parseStatus, type GateEvent, type GateStatus, type LastResult } from './events';
import { parseLastResult } from './events';
import {
  buildAnchor,
  gateUsToPhoneMs,
  type ClockAnchor,
  type ClockSyncResult,
  type PingSample,
} from './clockSync';
import { connectionNote, type ConnectFailure } from './connectionNote';
import { reconnectLoop } from './reconnect';

const perfNow = () =>
  typeof globalThis.performance?.now === 'function' ? globalThis.performance.now() : Date.now();
const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Module-level (NOT React state/refs) so a provider remount or re-render can't
// reset them mid-sync. syncInFlight serializes runs; syncCallId tags each call.
let syncInFlight = false;
let syncCallId = 0;
let lastAutoSyncedDeviceId: string | null = null;
// True while the gate is mid-run; clock-sync pings stand down so their replies
// don't contend with run-result notifications (and vice versa).
let gateBusy = false;

export type ConnStatus = 'idle' | 'scanning' | 'connecting' | 'connected' | 'reconnecting';
// atMs = phone monotonic timestamp when the notification was delivered to JS.
type EventListener = (raw: Uint8Array, parsed: GateEvent | null, atMs: number) => void;

type GateContextValue = {
  adapterOn: boolean;
  /** Why there is no gate, in words, or null. */
  connectNote: string | null;
  status: ConnStatus;
  devices: Device[];
  device: Device | null;
  gateStatus: GateStatus | null;
  lastResult: LastResult | null;
  scan: () => Promise<void>;
  quickConnect: () => Promise<void>;
  connectTo: (d: Device) => Promise<void>;
  disconnect: () => Promise<void>;
  arm1: () => Promise<void>;
  arm2: () => Promise<void>;
  startSequence: (minUnits?: number, maxUnits?: number) => Promise<void>;
  reset: () => Promise<void>;
  goNow: () => Promise<void>;
  readStatusNow: () => Promise<GateStatus | null>;
  readLastResultNow: () => Promise<LastResult | null>;
  clockSync: ClockSyncResult | null;
  syncing: boolean;
  syncClock: (reason?: string) => Promise<ClockSyncResult | null>;
  gateToPhoneMs: (gateUs: number) => number | null;
  subscribe: (cb: EventListener) => () => void;
};

const GateContext = createContext<GateContextValue | null>(null);

async function ensureAndroidPermissions(): Promise<boolean> {
  if (Platform.OS !== 'android') return true;
  const sdk = typeof Platform.Version === 'number' ? Platform.Version : 0;
  const perms =
    sdk >= 31
      ? [
          PermissionsAndroid.PERMISSIONS.BLUETOOTH_SCAN,
          PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT,
        ]
      : [PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION];
  const res = await PermissionsAndroid.requestMultiple(perms);
  return Object.values(res).every((v) => v === PermissionsAndroid.RESULTS.GRANTED);
}

export function GateProvider({ children }: { children: ReactNode }) {
  const [adapter, setAdapter] = useState('Unknown');
  const adapterOn = adapter === 'PoweredOn';
  const [failure, setFailure] = useState<ConnectFailure>(null);
  const [status, setStatus] = useState<ConnStatus>('idle');
  const [devices, setDevices] = useState<Record<string, Device>>({});
  const [device, setDevice] = useState<Device | null>(null);
  const [gateStatus, setGateStatus] = useState<GateStatus | null>(null);
  const [lastResult, setLastResult] = useState<LastResult | null>(null);
  const [clockSync, setClockSync] = useState<ClockSyncResult | null>(null);
  const [syncing, setSyncing] = useState(false);

  const listeners = useRef<Set<EventListener>>(new Set());
  const subs = useRef<Subscription[]>([]);
  const disconnectSub = useRef<Subscription | null>(null);
  const scanTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const deviceRef = useRef<Device | null>(null);
  const intentionalRef = useRef(false); // user asked to disconnect — don't auto-reconnect
  /** Goes up on every connect, reconnect and disconnect: whichever is newest wins. */
  const linkSeq = useRef(0);
  /** id of the gate the newest choice wants, or null */
  const wantedId = useRef<string | null>(null);
  /** Hang up a link that came up too late — unless the newest choice is that same gate. */
  const letGo = useCallback((late: Device) => {
    if (wantedId.current !== late.id) late.cancelConnection().catch(() => {});
  }, []);
  const attemptReconnectRef = useRef<() => void>(() => {});
  const clockAnchorRef = useRef<ClockAnchor | null>(null);
  // When set, the next Status notification resolves a pending PING (clock sync).
  const statusPingRef = useRef<((gateUs: number, atMs: number) => void) | null>(null);

  useEffect(() => {
    const s = onBleStateChange((st) => setAdapter(st));
    return () => s.remove();
  }, []);

  // Diagnostics: a remount or a flapping connection would defeat per-instance
  // guards. MOUNT/UNMOUNT spam or status thrash during a clock sync = the source.
  useEffect(() => {
    console.log('[GateProvider] MOUNT');
    return () => console.log('[GateProvider] UNMOUNT');
  }, []);
  useEffect(() => {
    console.log(`[GateProvider] status -> ${status}`);
  }, [status]);

  const subscribe = useCallback((cb: EventListener) => {
    listeners.current.add(cb);
    return () => {
      listeners.current.delete(cb);
    };
  }, []);

  const cleanupConnection = useCallback(() => {
    subs.current.forEach((s) => s.remove());
    subs.current = [];
    disconnectSub.current?.remove();
    disconnectSub.current = null;
  }, []);

  useEffect(() => () => cleanupConnection(), [cleanupConnection]);

  // One drop-handling per connection, callable from EVERY detection path: the
  // native disconnect event, the liveness watchdog, and monitor errors. Power
  // loss sends no disconnect packet, and the native event alone proved
  // unreliable on a pulled gate — the app kept "running" against a dead link.
  const droppedRef = useRef(false);
  const handleDrop = useCallback(() => {
    if (droppedRef.current) return;
    droppedRef.current = true;
    cleanupConnection();
    setDevice(null);
    setGateStatus(null);
    if (intentionalRef.current) {
      setStatus('idle');
      return;
    }
    attemptReconnectRef.current();
  }, [cleanupConnection]);

  // Ask the native stack directly (state query, NOT an event) whether the link
  // is really up; drop if not. Called on a timer and on any monitor error.
  const verifyLink = useCallback(async () => {
    const d = deviceRef.current;
    if (!d || droppedRef.current) return;
    try {
      if (!(await d.isConnected())) handleDrop();
    } catch {
      handleDrop();
    }
  }, [handleDrop]);

  // Wire up a freshly-connected device: monitors, reads, and a disconnect handler
  // that auto-reconnects unless the user asked to disconnect. Reused on both the
  // initial connect and every reconnect so state always resyncs.
  const attachDevice = useCallback(
    (d: Device) => {
      cleanupConnection();
      gateBusy = false; // fresh connection: assume idle until an event says otherwise
      droppedRef.current = false;
      deviceRef.current = d;
      setDevice(d);
      setStatus('connected');
      setSetting('last_gate_id', d.id).catch(() => {}); // sticky bridge (see quickConnect)

      disconnectSub.current = manager.onDeviceDisconnected(d.id, () => {
        handleDrop();
      });

      // Resync on (re)connect: re-read Status + LastResult (reliable reads).
      readStatus(d)
        .then((st) => st && setGateStatus(parseStatus(st)))
        .catch(() => {});
      readLastResult(d)
        .then((lr) => lr && setLastResult(parseLastResult(lr)))
        .catch(() => {});

      subs.current.push(
        monitorEvents(
          d,
          (raw) => {
            const atMs = perfNow(); // capture arrival ASAP, closest to BLE delivery
            const parsed = parseEvent(raw);
            if (parsed) {
              if (parsed.type === Evt.State) {
                gateBusy = parsed.state !== GateState.Idle && parsed.state !== GateState.Result;
              } else if (parsed.type === Evt.Go || parsed.type === Evt.Start || parsed.type === Evt.Countdown) {
                gateBusy = true;
              } else if (parsed.type === Evt.Finish) {
                gateBusy = false;
              }
            }
            listeners.current.forEach((l) => l(raw, parsed, atMs));
          },
          () => verifyLink(), // monitor errored: check the link is really alive
        ),
      );
      subs.current.push(
        monitorStatus(
          d,
          (raw) => {
            const atMs = perfNow();
            const s = parseStatus(raw);
            if (s) {
              setGateStatus(s);
              const resolve = statusPingRef.current;
              if (resolve) {
                statusPingRef.current = null;
                resolve(s.gateMicros, atMs);
              }
            }
          },
          () => verifyLink(), // monitor errored: check the link is really alive
        ),
      );
    },
    [cleanupConnection, handleDrop, verifyLink],
  );

  // Liveness watchdog: while 'connected', poll the native connection state every
  // 4s. Catches power-pulled gates whose disconnect event never arrives — the
  // event is an optimization, the poll is the guarantee.
  useEffect(() => {
    if (status !== 'connected') return undefined;
    const t = setInterval(() => {
      verifyLink();
    }, 4000);
    return () => clearInterval(t);
  }, [status, verifyLink]);

  // Retry reconnecting to the last device with backoff until it succeeds or the
  // user cancels (disconnect). Each attempt fails fast via the connect timeout.
  // The loop is in ./reconnect, where it can be tested.
  const attemptReconnect = useCallback(async () => {
    const d = deviceRef.current;
    if (!d || intentionalRef.current) {
      if (!d && !intentionalRef.current) setStatus((s) => (s === 'connecting' ? s : 'idle'));
      return;
    }
    const seq = ++linkSeq.current;
    wantedId.current = d.id;
    setStatus('reconnecting');
    const res = await reconnectLoop<Device>({
      connect: () => connect(d),
      isCurrent: () => linkSeq.current === seq && !intentionalRef.current,
      attach: attachDevice,
      release: letGo,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    });
    if (res === 'gave-up') {
      deviceRef.current = null;
      setFailure('no-answer');
      setStatus('idle');
    }
  }, [attachDevice, letGo]);

  useEffect(() => {
    attemptReconnectRef.current = () => {
      attemptReconnect();
    };
  }, [attemptReconnect]);

  const connectTo = useCallback(
    async (target: Device) => {
      stopScan();
      if (scanTimer.current) clearTimeout(scanTimer.current);
      intentionalRef.current = false;
      const seq = ++linkSeq.current;
      wantedId.current = target.id;
      setFailure(null);
      setStatus('connecting');
      try {
        const d = await connect(target);
        if (linkSeq.current === seq) attachDevice(d);
        else letGo(d); // no longer the newest choice
      } catch {
        if (linkSeq.current === seq) {
          setFailure('no-answer');
          setStatus('idle');
        }
      }
    },
    [attachDevice, letGo],
  );

  const scan = useCallback(async () => {
    if (!(await ensureAndroidPermissions())) return;
    setDevices({});
    setStatus('scanning');
    scanForGate(
      (d) => setDevices((prev) => (prev[d.id] ? prev : { ...prev, [d.id]: d })),
      () => {
        stopScan(); // release the native scanner on error, or later scans wedge
        setStatus('idle');
      },
    );
    scanTimer.current = setTimeout(() => {
      stopScan();
      setStatus((s) => (s === 'scanning' ? 'idle' : s));
    }, 12000);
  }, []);

  // One-tap: scan and auto-connect to the first gate that advertises the service.
  // Adopts an OS-held connection FIRST: after a timed-out connect the native
  // stack can complete the link late — the gate honors it and stops advertising,
  // so a scan would find nothing (the "needs an app restart" wedge).
  const quickConnect = useCallback(async () => {
    if (!(await ensureAndroidPermissions())) return;
    // Cancel, a second tap or another choice makes this scan stale: it may then neither
    // connect nor report that it found nothing.
    const seq = ++linkSeq.current;
    const stale = () => linkSeq.current !== seq;
    setFailure(null);
    setStatus('scanning');
    const held = await heldGateConnections();
    if (stale()) return;
    if (held.length) {
      connectTo(held[0]);
      return;
    }
    // Sticky bridge: with multiple SETS powered, every gate advertises the same
    // service — first-found could be the OTHER set's bridge, and the session
    // would then (correctly, per the membership filter) show only that set.
    // Prefer the last-connected gate for a short window before settling.
    const storedId = await getSetting('last_gate_id').catch(() => null);
    if (stale()) return;
    let firstSeen: Device | null = null;
    let claimed = false;
    const claim = (d: Device) => {
      if (claimed || stale()) return;
      claimed = true;
      connectTo(d);
    };
    scanForGate(
      (d) => {
        if (claimed) return;
        if (storedId && d.id === storedId) {
          claim(d); // our usual bridge answered — take it immediately
          return;
        }
        if (!firstSeen) {
          firstSeen = d;
          // no remembered bridge: take the first answer now; otherwise give the
          // remembered one a moment to answer before settling for another set's gate
          setTimeout(() => {
            if (!claimed && firstSeen) claim(firstSeen);
          }, storedId ? 1200 : 0);
        }
      },
      () => {
        if (stale()) return;
        stopScan(); // make sure the native scanner is really released on error
        setStatus('idle');
      },
    );
    if (scanTimer.current) clearTimeout(scanTimer.current);
    scanTimer.current = setTimeout(() => {
      if (!claimed && !stale()) {
        stopScan();
        setFailure('none-found');
        setStatus((s) => (s === 'scanning' ? 'idle' : s));
      }
    }, 12000);
  }, [connectTo]);

  const disconnect = useCallback(async () => {
    intentionalRef.current = true; // stop any auto-reconnect loop
    setFailure(null);
    linkSeq.current += 1;
    wantedId.current = null;
    stopScan();
    if (scanTimer.current) clearTimeout(scanTimer.current);
    const d = deviceRef.current;
    deviceRef.current = null;
    if (d) {
      try {
        await d.cancelConnection();
      } catch {
        /* already gone */
      }
    }
    setDevice(null);
    setStatus('idle');
  }, []);

  // Reliable on-demand reads (GATT reads don't get dropped the way notifications
  // can), used by the Timer screen to reconcile/recover from missed events.
  const readStatusNow = useCallback(async (): Promise<GateStatus | null> => {
    if (!device) return null;
    try {
      const raw = await readStatus(device);
      const s = raw ? parseStatus(raw) : null;
      if (s) setGateStatus(s);
      return s;
    } catch {
      return null;
    }
  }, [device]);

  const readLastResultNow = useCallback(async (): Promise<LastResult | null> => {
    if (!device) return null;
    try {
      const raw = await readLastResult(device);
      const lr = raw ? parseLastResult(raw) : null;
      if (lr) setLastResult(lr);
      return lr;
    } catch {
      return null;
    }
  }, [device]);

  // NTP-style clock sync: PING repeatedly; each PING makes the gate refresh the
  // Status characteristic (gate_micros) and notify; the reply resolves the ping.
  // NOTE: this depends on gate->phone NOTIFICATIONS, which drop on this setup
  // (same root cause as the FINISH-recovery work). The write (PING) uses the SAME
  // path as the working ARM command; if pings reach the gate but no sample lands,
  // it's the notification reply being lost — the logs below show exactly that.
  // Hard-capped at ~3s so it can never wedge the UI; falls back to fixed offset.
  const syncClock = useCallback(async (reason = 'manual'): Promise<ClockSyncResult | null> => {
    const pings = 8;
    const id = ++syncCallId;
    const d = deviceRef.current;
    if (!d) {
      console.warn(`[syncClock #${id}] aborted: no device (reason=${reason})`);
      return null;
    }
    // Module-level re-entrancy guard: survives any remount/re-render, so a
    // re-fired trigger can NEVER restart a run already in progress.
    if (syncInFlight) {
      console.log(`[syncClock #${id}] IGNORED — a sync is already in progress (reason=${reason})`);
      return null;
    }
    if (gateBusy) {
      console.log(`[syncClock #${id}] deferred — gate is busy with a run (reason=${reason})`);
      return null;
    }
    syncInFlight = true;
    setSyncing(true);
    console.log(`[syncClock #${id}] START reason=${reason} device=${d.id}`);
    const samples: PingSample[] = [];
    let result: ClockSyncResult | null = null;
    try {
      const deadline = perfNow() + 3000;
      for (let i = 0; i < pings; i++) {
        if (perfNow() >= deadline) {
          console.log(`[syncClock #${id}] 3s deadline reached — stopping`);
          break;
        }
        if (gateBusy) {
          console.log(`[syncClock #${id}] aborting mid-sweep — a run started; anchoring on ${samples.length} sample(s)`);
          break;
        }
        const tSend = perfNow();
        const got = await new Promise<{ gateUs: number; atMs: number } | null>((resolve) => {
          // ALWAYS settles (reply OR 400ms timeout). settled+clearTimeout ensure a
          // single ping resolves exactly once and its timer never lingers to null a
          // LATER ping's slot — that lingering timer was the hang.
          let settled = false;
          let timer: ReturnType<typeof setTimeout> | undefined;
          const finishPing = (val: { gateUs: number; atMs: number } | null) => {
            if (settled) return;
            settled = true;
            statusPingRef.current = null;
            if (timer) clearTimeout(timer);
            resolve(val);
          };
          statusPingRef.current = (gateUs, atMs) => finishPing({ gateUs, atMs });
          timer = setTimeout(() => finishPing(null), 400);
          sendCommand(d, Op.Ping)
            .then(() => console.log(`[syncClock #${id}] ping ${i + 1}/${pings}: write OK`))
            .catch((e) => console.warn(`[syncClock #${id}] ping ${i + 1}: write FAILED`, String(e)));
        });
        if (got) {
          const rttMs = got.atMs - tSend;
          console.log(`[syncClock #${id}] ping ${i + 1}: reply rtt=${rttMs.toFixed(1)}ms`);
          samples.push({ rttMs, gateUs: got.gateUs, midPhoneMs: tSend + rttMs / 2 });
        } else {
          console.log(`[syncClock #${id}] ping ${i + 1}: TIMEOUT (no reply)`);
        }
        await delay(30);
      }
      result = buildAnchor(samples);
      console.log(`[syncClock #${id}] DONE: ${samples.length} sample(s); anchor=${result ? 'SET' : 'NONE → fixed offset'}`);
      if (result) {
        clockAnchorRef.current = result.anchor;
        setClockSync(result);
      }
    } catch (e) {
      console.warn(`[syncClock #${id}] threw:`, String(e));
    } finally {
      syncInFlight = false;
      setSyncing(false);
    }
    return result;
  }, []);

  const gateToPhoneMs = useCallback((gateUs: number): number | null => {
    return clockAnchorRef.current ? gateUsToPhoneMs(gateUs, clockAnchorRef.current) : null;
  }, []);

  // Auto-sync EXACTLY ONCE per connection. The dedupe key is module-level
  // (lastAutoSyncedDeviceId), so even a provider remount can't cause a re-fire
  // for the same device. Leaving 'connected' resets it so a real reconnect syncs.
  // Manual Re-sync (gate.syncClock('manual')) bypasses this and the in-flight guard.
  useEffect(() => {
    if (status !== 'connected') {
      lastAutoSyncedDeviceId = null;
      return undefined;
    }
    const d = deviceRef.current;
    if (!d || lastAutoSyncedDeviceId === d.id) return undefined;
    lastAutoSyncedDeviceId = d.id;
    console.log(`[GateProvider] scheduling auto clock-sync for ${d.id}`);
    const t = setTimeout(() => syncClock('auto'), 1200);
    return () => clearTimeout(t);
  }, [status, device, syncClock]);

  const send = useCallback(
    async (op: Op, a0 = 0, a1 = 0) => {
      if (device) await sendCommand(device, op, a0, a1);
    },
    [device],
  );

  const arm1 = useCallback(() => send(Op.ArmMode1), [send]);
  const arm2 = useCallback(() => send(Op.ArmMode2), [send]);
  const startSequence = useCallback((min = 0, max = 0) => send(Op.StartSequence, min, max), [send]);
  const reset = useCallback(() => send(Op.Reset), [send]);
  const goNow = useCallback(() => send(Op.GoNow), [send]);

  const value: GateContextValue = {
    adapterOn,
    connectNote: connectionNote(status, adapter, failure),
    status,
    devices: Object.values(devices),
    device,
    gateStatus,
    lastResult,
    scan,
    quickConnect,
    connectTo,
    disconnect,
    arm1,
    arm2,
    startSequence,
    reset,
    goNow,
    readStatusNow,
    readLastResultNow,
    clockSync,
    syncing,
    syncClock,
    gateToPhoneMs,
    subscribe,
  };

  return <GateContext.Provider value={value}>{children}</GateContext.Provider>;
}

export function useGate(): GateContextValue {
  const ctx = useContext(GateContext);
  if (!ctx) throw new Error('useGate must be used within a GateProvider');
  return ctx;
}
