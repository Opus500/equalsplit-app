// App-wide, SQLite-backed settings exposed reactively via useSettings().
//
// Gone from here, 2026-09: the reaction-offset / measured-latency / correction-
// mode / latency-sample fields and the v2-engine toggle. All five served the v1
// Timer, which the firmware stopped speaking to in July and which is deleted.
// The database keys they wrote (reaction_offset_ms, measured_audio_latency_ms,
// correction_mode, use_v2_engine) and log_standalone (runs started with a gate's button
// are always saved now) may still exist in a settings table; nothing
// reads them, and a stray row in a key/value table is not worth a migration.
// Reaction mode returns with the gate buzzer at the PCB respin, on the v2 engine,
// and will want its own calibration rather than this one.

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from 'react';

import { DEFAULT_DELAYS, parseDelays, type StartDelays, type StartMode } from '../ble/startPlan';
import { getSetting, setSetting } from '../db/database';

type SettingsValue = {
  ready: boolean;
  // Developer/Advanced mode. OFF (default) hides all diagnostic/technical UI
  // (±X accuracy, clock-sync detail, raw split values, the Debug tab); the
  // underlying data is still measured and stored — this only gates display.
  devMode: boolean;
  /** What starts the clock on the Timer, when the start gate can do it. Chosen on the Timer,
   *  not in Settings. */
  startMode: StartMode;
  /** The waits before each of its beeps (src/ble/startPlan.ts). */
  startDelays: StartDelays;
  /** Metres from the buzzer to the athlete, for the sound-travel compensation
   *  (2.915 ms per metre). Default 2 m. */
  soundDistanceM: number;
  setDevMode: (on: boolean) => void;
  setStartMode: (m: StartMode) => void;
  setStartDelays: (d: StartDelays) => void;
  setSoundDistanceM: (m: number) => void;
};

const SettingsContext = createContext<SettingsValue | null>(null);

export function SettingsProvider({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);
  const [devMode, setDev] = useState(false);
  const [startMode, setSM] = useState<StartMode>('mode1');
  const [startDelays, setSD] = useState<StartDelays>(DEFAULT_DELAYS);
  const [soundDistanceM, setDist] = useState(2);

  useEffect(() => {
    (async () => {
      try {
        setDev((await getSetting('dev_mode')) === '1');
        const m = await getSetting('start_signal');
        setSM(m === '1' ? 'mode2' : m === 'quick' ? 'quick' : 'mode1');
        setSD(parseDelays(await getSetting('start_delays'), await getSetting('marks_wait_ms')));
        const d = parseFloat((await getSetting('sound_distance_m')) ?? '');
        if (Number.isFinite(d)) setDist(Math.min(20, Math.max(0, d)));
      } catch {
        /* keep defaults */
      } finally {
        setReady(true);
      }
    })();
  }, []);

  const setDevMode = useCallback((on: boolean) => {
    setDev(on);
    setSetting('dev_mode', on ? '1' : '0').catch(() => {});
  }, []);

  const setStartMode = useCallback((m: StartMode) => {
    setSM(m);
    // '0' and '1' are from before quick start: an older app reads anything else as Mode 1.
    setSetting('start_signal', m === 'mode2' ? '1' : m === 'quick' ? 'quick' : '0').catch(() => {});
  }, []);

  const setStartDelays = useCallback((d: StartDelays) => {
    setSD(d);
    setSetting('start_delays', JSON.stringify({ set: d.set, go: d.go, quick: d.quick })).catch(() => {});
    setSetting('marks_wait_ms', String(d.marks.min)).catch(() => {});
  }, []);

  const setSoundDistanceM = useCallback((m: number) => {
    const v = Math.min(20, Math.max(0, Math.round(m * 2) / 2));
    setDist(v);
    setSetting('sound_distance_m', String(v)).catch(() => {});
  }, []);

  return (
    <SettingsContext.Provider
      value={{
        ready,
        devMode,
        startMode,
        startDelays,
        soundDistanceM,
        setDevMode,
        setStartMode,
        setStartDelays,
        setSoundDistanceM,
      }}
    >
      {children}
    </SettingsContext.Provider>
  );
}

export function useSettings(): SettingsValue {
  const ctx = useContext(SettingsContext);
  if (!ctx) throw new Error('useSettings must be used within a SettingsProvider');
  return ctx;
}
