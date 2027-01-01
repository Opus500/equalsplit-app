// Today's runs, one tap from the Timer: a row with the count, and a sheet with the list.
//
// READ-ONLY. Changing or deleting a run stays in History, which the sheet links to.
// "Today" is the session the app is saving into now, so the list matches the one History
// shows for today.

import { useCallback, useEffect, useState } from 'react';
import { AppState, FlatList, Pressable, StyleSheet, Text, View } from 'react-native';

import { getTodayRuns, onRunsChanged, resolvedAthlete, resolvedDrill, type RunRow } from '../db/database';
import { runFlag } from '../runs/flags';
import { modeLabel } from '../runs/format';
import { CAUTION, INK_BRIGHT, INTERACTIVE, LINE, MUTED, SURFACE } from '../theme';
import { SheetHost } from './SheetHost';

const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

export function TodayRuns({ onOpenHistory }: { onOpenHistory?: () => void }) {
  const [runs, setRuns] = useState<RunRow[]>([]);
  const [open, setOpen] = useState(false);

  const load = useCallback(() => {
    getTodayRuns()
      .then(setRuns)
      .catch(() => {});
  }, []);
  // On mount, whenever a run is saved or deleted anywhere, and on coming back to the app
  // (which may be the next day).
  useEffect(() => {
    load();
    const off = onRunsChanged(load);
    const sub = AppState.addEventListener('change', (st) => {
      if (st === 'active') load();
    });
    return () => {
      off();
      sub.remove();
    };
  }, [load]);

  const count = runs.length;
  return (
    <>
      <Pressable
        onPress={() => {
          load(); // names may have been edited in History since
          setOpen(true);
        }}
        accessibilityRole="button"
        style={({ pressed }) => [styles.row, pressed && styles.dim]}
      >
        <Text style={styles.rowText}>
          {count ? `Today: ${count} run${count === 1 ? '' : 's'}` : 'No runs yet today'}
        </Text>
        <Text style={styles.chev}>›</Text>
      </Pressable>

      <SheetHost visible={open} animationType="slide" onRequestClose={() => setOpen(false)}>
        <View style={styles.sheet}>
          <Pressable style={styles.backdrop} onPress={() => setOpen(false)} accessibilityLabel="Close" />
          <View style={styles.card}>
            <View style={styles.head}>
              <Text style={styles.title}>Today&apos;s runs</Text>
              <Pressable onPress={() => setOpen(false)} accessibilityRole="button" style={styles.close}>
                <Text style={styles.link}>Done</Text>
              </Pressable>
            </View>
            <FlatList
              data={runs}
              keyExtractor={(r) => r.id}
              style={styles.list}
              ListEmptyComponent={<Text style={styles.sub}>Runs you time today show up here.</Text>}
              renderItem={({ item }) => (
                <View style={styles.run}>
                  <View style={styles.runText}>
                    <Text style={styles.name} numberOfLines={1}>
                      {resolvedAthlete(item).name ?? 'No athlete'}
                    </Text>
                    <Text style={styles.sub} numberOfLines={1}>
                      {resolvedDrill(item).name ?? modeLabel(item.mode)} · {clock(item.created_at)}
                    </Text>
                    {runFlag(item.status, item.raw_json) ? (
                      <Text style={styles.flag}>{runFlag(item.status, item.raw_json)}</Text>
                    ) : null}
                  </View>
                  <Text style={styles.time}>{(item.total_ms / 1000).toFixed(3)}</Text>
                </View>
              )}
            />
            {onOpenHistory ? (
              <Pressable
                onPress={() => {
                  setOpen(false);
                  onOpenHistory();
                }}
                accessibilityRole="button"
                style={({ pressed }) => [styles.more, pressed && styles.dim]}
              >
                <Text style={styles.link}>Open full History  ›</Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      </SheetHost>
    </>
  );
}

const styles = StyleSheet.create({
  row: { minHeight: 48, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6 },
  rowText: { color: INTERACTIVE, fontSize: 15, fontWeight: '600' },
  chev: { color: INTERACTIVE, fontSize: 18, fontWeight: '700' },
  sheet: { flex: 1, justifyContent: 'flex-end', alignItems: 'center' },
  backdrop: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(0,0,0,0.6)' },
  card: {
    width: '100%',
    maxWidth: 680,
    maxHeight: '75%',
    backgroundColor: SURFACE,
    borderTopLeftRadius: 16,
    borderTopRightRadius: 16,
    paddingHorizontal: 18,
    paddingTop: 8,
    paddingBottom: 30,
  },
  head: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  title: { color: INK_BRIGHT, fontSize: 18, fontWeight: '800' },
  close: { minHeight: 48, minWidth: 48, alignItems: 'flex-end', justifyContent: 'center' },
  list: { flexGrow: 0 },
  run: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    minHeight: 56,
    paddingVertical: 6,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: LINE,
  },
  runText: { flex: 1, minWidth: 0 },
  name: { color: INK_BRIGHT, fontSize: 16, fontWeight: '600' },
  sub: { color: MUTED, fontSize: 13, marginTop: 1 },
  flag: { color: CAUTION, fontSize: 13, fontWeight: '600', marginTop: 1 },
  time: { color: INK_BRIGHT, fontSize: 20, fontWeight: '800', fontVariant: ['tabular-nums'] },
  more: { minHeight: 52, alignItems: 'center', justifyContent: 'center', marginTop: 6 },
  link: { color: INTERACTIVE, fontSize: 16, fontWeight: '700' },
  dim: { opacity: 0.6 },
});
