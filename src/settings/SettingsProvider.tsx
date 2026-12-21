// App-wide, SQLite-backed settings exposed reactively via useSettings().
//
// Gone from here, 2026-09: the reaction-offset / measured-latency / correction-
// mode / latency-sample fields and the v2-engine toggle. All five served the v1
// Timer, which the firmware stopped speaking to in July and which is deleted.
// The database keys they wrote (reaction_offset_ms, measured_audio_latency_ms,
// correction_mode, use_v2_engine) may still exist in a settings table; nothing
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

import { getSetting, setSetting } from '../db/database';

type SettingsValue = {
  ready: boolean;
  // Developer/Advanced mode. OFF (default) hides all diagnostic/technical UI
  // (±X accuracy, clock-sync detail, raw split values, the Debug tab); the
  // underlying data is still measured and stored — this only gates display.
  devMode: boolean;
  // Opt-in (default OFF): reconstruct + log a gate's own B1 standalone Mode-1 run
  // from the event stream while connected. OFF by default because B1/B2 emit the
  // same BUTTON_PRESS, so a Mode-2 standalone would be mis-logged — see
  // StandaloneObserver in v2.ts. Never interferes with app-armed runs.
  logStandalone: boolean;
  // Start-signal mode (v3 start gate with a buzzer): the Timer's Arm becomes
  // "set ... go" from the gate, and the run is timed from the go tone. Off by
  // default; the setting is only offered when a gate reports the capability.
  startSignal: boolean;
  /** Metres from the buzzer to the athlete, for the sound-travel compensation
   *  (2.915 ms per metre). Default 2 m. */
  soundDistanceM: number;
  setDevMode: (on: boolean) => void;
  setLogStandalone: (on: boolean) => void;
  setStartSignal: (on: boolean) => void;
  setSoundDistanceM: (m: number) => void;
};

const SettingsContext = createContext<SettingsValue | null>(null);

export function SettingsProvider({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);
  const [devMode, setDev] = useState(false);
  const [logStandalone, setLogSA] = useState(false);
  const [startSignal, setSS] = useState(false);
  const [soundDistanceM, setDist] = useState(2);

  useEffect(() => {
    (async () => {
      try {
        setDev((await getSetting('dev_mode')) === '1');
        setLogSA((await getSetting('log_standalone')) === '1');
        setSS((await getSetting('start_signal')) === '1');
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

  const setLogStandalone = useCallback((on: boolean) => {
    setLogSA(on);
    setSetting('log_standalone', on ? '1' : '0').catch(() => {});
  }, []);

  const setStartSignal = useCallback((on: boolean) => {
    setSS(on);
    setSetting('start_signal', on ? '1' : '0').catch(() => {});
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
        logStandalone,
        startSignal,
        soundDistanceM,
        setDevMode,
        setLogStandalone,
        setStartSignal,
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
