// Session history. A session = one calendar day of runs. Tap a session to see
// its runs, with a run count (+ an average only when the visible runs are a
// comparable set — one drill type and one mode), an athlete filter, per-run
// delete, and tap-a-run to edit its athlete/drill tags. No session "best": a
// session can mix incomparable modes/drills. Totals are the raw gate measurement
// (the reaction correction is unreliable; see LATENCY.md).

import { useCallback, useEffect, useState } from 'react';
import {
  Alert,
  FlatList,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

import { SheetHost } from '../components/SheetHost';

import {
  deleteRun,
  getRuns,
  getSessions,
  resolvedAthlete,
  resolvedDrill,
  setSessionName,
  updateRunAthlete,
  updateRunDrill,
  type RunRow,
  type SessionRow,
} from '../db/database';
import { useSettings } from '../settings/SettingsProvider';
import { formatTags, modeLabel } from '../runs/format';
import { topPad, useLayout } from '../layout';
import { REPEAT_MODE, parseRepSetJson, runStartSource } from '../ble/repeats';
import { AthletePickerModal } from '../components/AthletePicker';
import { DrillPickerModal } from '../components/DrillPicker';
import { VideoPlayerModal } from '../components/VideoPlayerModal';
import {
  CAMERA_ROLL_DENIED_MESSAGE,
  CAMERA_ROLL_DENIED_TITLE,
  exportClipToCameraRoll,
  shareClip,
} from '../video/clips';
import { runFlag } from '../runs/flags';
import { effectiveRunDate, isBackdated } from '../runs/rundate';
import { runShareLine, sessionShareText, shareText } from '../share';
import {
  ACCURACY,
  CAUTION,
  DESTRUCTIVE,
  EDITED,
  INTERACTIVE,
  INTERACTIVE_STRONG,
  METHOD,
} from '../theme';

const fmt = (ms: number) => (Math.max(0, ms) / 1000).toFixed(3);
// Display label: the custom name if set, else the auto date. The date (s.name)
// stays available as a subtitle so a renamed session still shows when it was.
const sessionLabel = (s: SessionRow) => (s.custom_name?.trim() ? s.custom_name.trim() : s.name);
// Total is the raw gate measurement; the (unreliable) reaction correction is
// applied only to the reaction in dev mode, never to the total. See LATENCY.md.
const totalOf = (r: RunRow) => r.total_ms;
const adjReaction = (r: RunRow) => Math.max(0, r.split1_ms - r.reaction_offset_ms);

// Per-run correction breakdown stored at save time (see TimerScreen applyFinish).
type RawMeta = {
  source?: 'synced' | 'fixed';
  confMs?: number;
  early?: boolean;
  implausible?: boolean;
};
const parseMeta = (r: RunRow): RawMeta => {
  if (!r.raw_json) return {};
  try {
    return JSON.parse(r.raw_json) as RawMeta;
  } catch {
    return {};
  }
};

export default function HistoryScreen({
  isActive,
  onBack,
}: {
  isActive: boolean;
  /**
   * Close History. Absent when it is not being presented over something.
   *
   * TWO LEVELS OF BACK, and only one of them is this. Inside a session the ‹ returns
   * to the session list, as it always has; at the list level it closes the screen.
   * Wiring both to the same handler would make one tap from a session skip the list
   * entirely — the level a coach is usually trying to get back to.
   */
  onBack?: () => void;
}) {
  const { devMode } = useSettings();
  const { insets } = useLayout();
  const [sessions, setSessions] = useState<SessionRow[]>([]);
  const [selected, setSelected] = useState<SessionRow | null>(null);
  const [runs, setRuns] = useState<RunRow[]>([]);
  const [athleteFilter, setAthleteFilter] = useState<string | null>(null);
  const [editing, setEditing] = useState<RunRow | null>(null);
  // Which rep set has its intervals showing. One at a time — the list is long.
  const [expanded, setExpanded] = useState<string | null>(null);
  const [playing, setPlaying] = useState<RunRow | null>(null);

  /**
   * Share a run's VIDEO — the file, not the numbers.
   *
   * Distinct from shareText below, which sends the times as a line of text. Both
   * are "share this run" and they send completely different things, so both exist
   * and each says which it is.
   */
  const exportRunVideo = useCallback(async (clipId: string | null) => {
    try {
      const r = await exportClipToCameraRoll(clipId);
      if (r === 'denied') Alert.alert(CAMERA_ROLL_DENIED_TITLE, CAMERA_ROLL_DENIED_MESSAGE);
      else if (r === 'missing') Alert.alert('Video deleted', 'There is nothing left to save.');
      else Alert.alert('Saved', 'The video is in your camera roll. It stays in the app too.');
    } catch (e) {
      Alert.alert('Could not save', String(e));
    }
  }, []);

  const shareRunVideo = useCallback(async (clipId: string | null) => {
    try {
      if (!(await shareClip(clipId))) {
        Alert.alert('Video deleted', "This run's video was removed, so there is nothing to share.");
      }
    } catch (e) {
      Alert.alert('Could not share', String(e));
    }
  }, []);
  const [picking, setPicking] = useState(false);
  const [pickingDrill, setPickingDrill] = useState(false);
  const [renaming, setRenaming] = useState(false);

  const loadSessions = useCallback(async () => {
    setSessions(await getSessions());
  }, []);

  const renameSelected = useCallback(
    async (name: string) => {
      if (!selected) return;
      await setSessionName(selected.id, name);
      setSelected({ ...selected, custom_name: name.trim() || null });
      await loadSessions();
    },
    [selected, loadSessions],
  );

  useEffect(() => {
    if (isActive && !selected) loadSessions();
  }, [isActive, selected, loadSessions]);

  const openSession = useCallback(async (s: SessionRow) => {
    setSelected(s);
    setAthleteFilter(null);
    setRuns(await getRuns(s.id));
  }, []);

  /**
   * Reload the session's runs, and HAND THEM BACK.
   *
   * The callers need the fresh row, not just the fresh list: patching a field onto the
   * open editor's snapshot is what left it showing the old athlete after a reassign.
   */
  const refreshRuns = useCallback(async () => {
    if (!selected) return null;
    const rows = await getRuns(selected.id);
    setRuns(rows);
    return rows;
  }, [selected]);

  // Reassignment goes through the roster by ID — never by name text.
  const reassign = useCallback(
    async (athleteId: string | null) => {
      if (!editing) return;
      await updateRunAthlete(editing.id, athleteId);
      // FROM THE DATABASE, not patched onto the snapshot. `athlete_id` was set on the
      // open row and nothing else was — but the editor displays the NAME, which
      // resolvedAthlete reads from athlete_display_name, and that still held the
      // previous athlete's. The picker returned, the editor re-rendered, and it showed
      // the old value until the run was closed and reopened.
      const rows = await refreshRuns();
      setEditing(rows?.find((r) => r.id === editing.id) ?? null);
    },
    [editing, refreshRuns],
  );

  const setDrill = useCallback(
    async (drillId: string | null) => {
      if (!editing) return;
      await updateRunDrill(editing.id, drillId);
      // Same as reassign: the drill NAME is resolved from the row, so a patched id
      // leaves the label stale.
      const rows = await refreshRuns();
      setEditing(rows?.find((r) => r.id === editing.id) ?? null);
    },
    [editing, refreshRuns],
  );

  /**
   * Close the editor AND anything it opened.
   *
   * One exit, because the host is one thing now: dismissing while a picker is the
   * visible content would otherwise leave `picking` set, so the next run tapped would
   * open straight into the athlete list instead of the editor.
   */
  const closeEditor = useCallback(() => {
    setEditing(null);
    setPicking(false);
    setPickingDrill(false);
  }, []);

  const confirmDelete = useCallback(
    (run: RunRow) => {
      Alert.alert('Delete run', `Delete run #${run.display_index} (${fmt(totalOf(run))}s)?`, [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: async () => {
            await deleteRun(run.id);
            if (!selected) return;
            const remaining = await getRuns(selected.id);
            if (remaining.length === 0) {
              setSelected(null);
              await loadSessions();
            } else {
              setRuns(remaining);
            }
          },
        },
      ]);
    },
    [selected, loadSessions],
  );

  if (selected) {
    // Filter by athlete RECORD, not name text, so two same-named athletes are
    // separate chips and a rename doesn't split someone's history in two.
    // Key '' = Unassigned, which is a real state worth filtering to (it's how you
    // find the runs still needing attribution — 366 of them after migration).
    const seen = new Map<string, string>(); // key -> chip label
    for (const r of runs) {
      const key = r.athlete_id ?? '';
      if (seen.has(key)) continue;
      const { name, archived } = resolvedAthlete(r);
      seen.set(key, key === '' ? 'Unassigned' : `${name ?? '—'}${archived ? ' (archived)' : ''}`);
    }
    const athletes = [...seen.entries()];
    const shown = athleteFilter == null ? runs : runs.filter((r) => (r.athlete_id ?? '') === athleteFilter);
    // Average only when the visible valid runs are actually comparable: one drill
    // type AND one mode. Otherwise an average mixes incomparable runs, so omit it.
    const validShown = shown.filter((r) => r.status === 'valid');
    // Group by drill RECORD: '30m' vs '30M' must not read as two drills.
    const drillSet = new Set(validShown.map((r) => r.drill_id ?? (r.drill_type ?? '').trim()));
    const modeSet = new Set(validShown.map((r) => r.mode));
    const comparable = validShown.length > 0 && drillSet.size === 1 && modeSet.size === 1;
    const avg = comparable
      ? validShown.reduce((a, r) => a + totalOf(r), 0) / validShown.length
      : null;
    const avgDrill = comparable ? resolvedDrill(validShown[0]).name : null;
    const avgLabel = `Avg${avgDrill ? ` · ${avgDrill}` : ` · ${modeLabel([...modeSet][0])}`}`;

    return (
      <View style={[styles.container, { paddingTop: topPad(insets) }]}>
        <View style={styles.headerRow}>
          <Pressable onPress={() => setSelected(null)} style={styles.backBtn}>
            <Text style={styles.back}>‹</Text>
          </Pressable>
          <Pressable style={styles.titleCol} onPress={() => setRenaming(true)} hitSlop={6}>
            <Text style={styles.detailTitle} numberOfLines={1}>
              {sessionLabel(selected)} <Text style={styles.editHint}>✎</Text>
            </Text>
            {selected.custom_name?.trim() ? (
              <Text style={styles.titleSub}>{selected.name}</Text>
            ) : null}
          </Pressable>
          {shown.length ? (
            <Pressable
              onPress={() =>
                shareText(
                  sessionShareText(
                    sessionLabel(selected),
                    selected.name,
                    // Resolve through the roster so shared text matches what's on
                    // screen (a renamed athlete must not export their old name).
                    [...shown]
                      .sort((a, b) => a.run_index - b.run_index)
                      .map((r) => ({
                        athleteName: resolvedAthlete(r).name,
                        drillType: resolvedDrill(r).name,
                        totalMs: r.total_ms,
                        flag: runFlag(r.status, r.raw_json),
                      })),
                  ),
                )
              }
              style={({ pressed }) => [styles.headerShare, pressed && { opacity: 0.6 }]}
            >
              <Text style={styles.headerShareText}>⤴ Share</Text>
            </Pressable>
          ) : null}
        </View>

        {athletes.length ? (
          <View style={styles.filterRow}>
            <FilterChip label="All" active={athleteFilter == null} onPress={() => setAthleteFilter(null)} />
            {athletes.map(([key, label]) => (
              <FilterChip
                key={key || '__unassigned'}
                label={label}
                active={athleteFilter === key}
                onPress={() => setAthleteFilter((cur) => (cur === key ? null : key))}
              />
            ))}
          </View>
        ) : null}

        <View style={styles.summary}>
          <Stat label="Runs" value={`${shown.length}`} />
          {avg != null ? <Stat label={avgLabel} value={`${fmt(avg)}s`} /> : null}
        </View>

        <FlatList
          data={shown}
          keyExtractor={(r) => r.id}
          ListEmptyComponent={<Text style={styles.empty}>No runs.</Text>}
          renderItem={({ item }) => {
            const meta = parseMeta(item);
            const who = resolvedAthlete(item);
            const tags = formatTags(who.name, resolvedDrill(item).name);
            // A rep set is ONE entry with its intervals folded away — a 3x400
            // listed as three rows would read as three separate efforts.
            const repSet = item.mode === REPEAT_MODE ? parseRepSetJson(item.raw_json) : null;
            // A hand-started run is valid but not gate-accurate, and the row
            // has to say so — the fact travels in raw_json, not just the UI.
            const startSrc = runStartSource(item.raw_json);
            const handStarted = startSrc === 'tap';
            // g2 start signal: timed from the gate's go beep, so it includes reaction.
            const goStart = startSrc === 'buzzer' ? 'GO beep' : startSrc === 'button' ? 'button 2' : null;
            const open = expanded === item.id;
            return (
              <View>
              <Pressable style={styles.runRow} onPress={() => setEditing(item)}>
                <View style={styles.runLeft}>
                  <View style={styles.runLeftTop}>
                    <Text style={styles.runIdx}>#{item.display_index}</Text>
                    <Text style={styles.runMode}>{modeLabel(item.mode)}</Text>
                  </View>
                  <Text
                    style={[
                      styles.runTags,
                      !tags && styles.runTagsEmpty,
                      // legacy = a name that never got linked to a roster record
                      who.legacy && styles.runTagsLegacy,
                    ]}
                    numberOfLines={1}
                  >
                    {tags || '+ assign'}
                  </Text>
                </View>
                <View style={{ flex: 1 }} />
                {item.mode === 2 ? (
                  <View style={styles.runM2}>
                    <Text
                      style={[styles.runSplits, devMode && meta.implausible && styles.runUnreliable]}
                    >
                      {devMode
                        ? meta.implausible
                          ? 'unreliable'
                          : fmt(adjReaction(item))
                        : fmt(item.split1_ms)}{' '}
                      / {fmt(item.split2_ms)}
                    </Text>
                    {devMode ? (
                      meta.confMs ? (
                        <Text style={styles.runConf}>reaction ±{meta.confMs} ms · synced</Text>
                      ) : (
                        <Text style={styles.runConfDim}>
                          {meta.source === 'fixed' ? 'fixed offset' : 'no ±X'}
                        </Text>
                      )
                    ) : (
                      <Text style={styles.runConfDim}>raw reaction · exact split</Text>
                    )}
                  </View>
                ) : null}
                {runFlag(item.status, item.raw_json) ? (
                  <Text style={styles.flagTag}>{runFlag(item.status, item.raw_json)}</Text>
                ) : null}
                {handStarted ? <Text style={styles.handTag}>hand-started</Text> : null}
                {goStart ? <Text style={styles.handTag}>{goStart}</Text> : null}
                {/* FLAGGED, not re-grouped. A session is a record of an afternoon,
                    and moving a run out of the one it was recorded in is a bigger
                    claim than fixing where a point sits on a chart — so the run
                    stays in today's session and says that it did not happen today. */}
                {isBackdated(item.performed_at, item.created_at) ? (
                  <Text style={styles.backdatedTag}>
                    {new Date(effectiveRunDate(item.performed_at, item.created_at)).toLocaleDateString(
                      undefined,
                      { day: 'numeric', month: 'short', year: '2-digit' },
                    )}
                  </Text>
                ) : null}
                <Text style={styles.runTotal}>{fmt(totalOf(item))}s</Text>
                {/* Only when there is footage. Absent rather than disabled: a
                    permanently greyed control on most rows is noise. */}
                {item.clip_id ? (
                  <Pressable
                    onPress={() => setPlaying(item)}
                    style={styles.rowIcon}
                    accessibilityLabel="Play this run's video"
                  >
                    <Text style={styles.playGlyph}>▶</Text>
                  </Pressable>
                ) : null}
                {/* Sharing the FOOTAGE, distinct from the share below it, which
                    sends the run's numbers as text. Only on rows that have a clip,
                    for the same reason as the play control: a permanently greyed
                    button on most rows is noise. */}
                {item.clip_id ? (
                  <Pressable
                    onPress={() => void shareRunVideo(item.clip_id)}
                    style={styles.rowIcon}
                    accessibilityLabel="Share this run's video"
                  >
                    <Text style={styles.clipShareGlyph}>⇪</Text>
                  </Pressable>
                ) : null}
                {item.clip_id ? (
                  <Pressable
                    onPress={() => void exportRunVideo(item.clip_id)}
                    style={styles.rowIcon}
                    accessibilityLabel="Save this run's video to the camera roll"
                  >
                    <Text style={styles.clipShareGlyph}>⤓</Text>
                  </Pressable>
                ) : null}
                <Pressable
                  onPress={() =>
                    shareText(
                      runShareLine(
                        resolvedAthlete(item).name,
                        resolvedDrill(item).name,
                        item.total_ms,
                        runFlag(item.status, item.raw_json),
                      ),
                    )
                  }
                  style={styles.rowIcon}
                >
                  <Text style={styles.shareGlyph}>⤴</Text>
                </Pressable>
                <Pressable onPress={() => confirmDelete(item)} style={styles.rowIcon}>
                  <Text style={styles.delText}>✕</Text>
                </Pressable>
              </Pressable>

              {repSet && repSet.intervals.length ? (
                <>
                  <Pressable
                    onPress={() => setExpanded(open ? null : item.id)}
                    hitSlop={6}
                    style={({ pressed }) => [styles.repToggle, pressed && { opacity: 0.6 }]}
                  >
                    <Text style={styles.repToggleText}>
                      {open ? '▾' : '▸'}  {repSet.intervals.length} × lap · avg{' '}
                      {fmt(Math.round(item.total_ms / repSet.intervals.length))}s
                    </Text>
                  </Pressable>
                  {open
                    ? repSet.intervals.map((ms, i) => (
                        <View key={i} style={styles.repRow}>
                          <Text style={styles.repIdx}>{i + 1}</Text>
                          <Text style={styles.repTime}>{fmt(ms)}s</Text>
                        </View>
                      ))
                    : null}
                </>
              ) : null}
              </View>
            );
          }}
        />

        {/* ONE HOST, THREE CONTENTS — the reported freeze, and the reason for it.
            
            The editor and the two pickers used to be three separate <Modal>s, and
            "assign athlete" asked iOS to present the picker while the editor was
            already presented. iOS presents one at a time: the second request was
            dropped and left a modal window with no content, invisible and eating
            every touch, which is why the picker never appeared and History could not
            be left afterwards.

            Switching the CONTENT of a host that is already up changes no presentation
            at all. Hiding the editor and showing the picker instead would have been a
            dismiss racing a present in one commit — an intermittent failure in place
            of a reliable one, which is worse. `editing` stays set throughout, so the
            pickers still know which run they are for and closing one returns to the
            editor rather than to the list. */}
        <SheetHost visible={!!editing} onRequestClose={closeEditor}>
          {picking ? (
            <AthletePickerModal
              embedded
              visible
              currentId={editing?.athlete_id ?? null}
              title={editing ? `Athlete for run #${editing.display_index}` : 'Choose athlete'}
              onClose={() => setPicking(false)}
              onPick={reassign}
            />
          ) : pickingDrill ? (
            /* 'all' here, unlike the timers: re-tagging a run may legitimately
               target an engine drill (L Drill / Shuttle Run). */
            <DrillPickerModal
              embedded
              visible
              currentId={editing?.drill_id ?? null}
              kind="all"
              title={editing ? `Drill for run #${editing.display_index}` : 'Choose drill'}
              onClose={() => setPickingDrill(false)}
              onPick={(d) => setDrill(d?.id ?? null)}
            />
          ) : (
            <RunEditBody
              run={editing}
              onClose={closeEditor}
              onOpenPicker={() => setPicking(true)}
              onOpenDrillPicker={() => setPickingDrill(true)}
            />
          )}
        </SheetHost>

        <RenameModal
          visible={renaming}
          initial={selected.custom_name ?? ''}
          dateName={selected.name}
          onClose={() => setRenaming(false)}
          onSubmit={renameSelected}
        />

        <VideoPlayerModal
          visible={!!playing}
          clipId={playing?.clip_id ?? null}
          title={playing ? `#${playing.display_index} · ${fmt(totalOf(playing))}s` : undefined}
          subtitle={
            playing
              ? [resolvedAthlete(playing).name, resolvedDrill(playing).name]
                  .filter(Boolean)
                  .join(' · ')
              : undefined
          }
          onClose={() => setPlaying(null)}
        />
      </View>
    );
  }

  return (
    <View style={[styles.container, { paddingTop: topPad(insets) }]}>
      <View style={styles.listHeader}>
        {onBack ? (
          <Pressable onPress={onBack} style={styles.backBtn}>
            <Text style={styles.back}>‹</Text>
          </Pressable>
        ) : null}
        <Text style={styles.title}>History</Text>
      </View>
      <FlatList
        data={sessions}
        keyExtractor={(s) => s.id}
        ListEmptyComponent={<Text style={styles.empty}>No sessions yet. Finish a run to start one.</Text>}
        renderItem={({ item }) => (
          <Pressable style={styles.sessRow} onPress={() => openSession(item)}>
            <View style={{ flex: 1 }}>
              <Text style={styles.sessName} numberOfLines={1}>
                {sessionLabel(item)}
              </Text>
              <Text style={styles.sessSub}>
                {item.custom_name?.trim() ? `${item.name} · ` : ''}
                {item.runCount} run{item.runCount === 1 ? '' : 's'}
              </Text>
              {/* WHICH SESSIONS HOLD THE ORPHANS. A run with no athlete belongs to
                  nobody, so the roster cannot list it — the count on the way in says
                  how many exist, and this says where. Tapping through lands on the
                  session, where the Unassigned chip already filters to exactly these.
                  Without this middle step the badge points at a haystack. */}
              {item.unassignedCount > 0 ? (
                <Text style={styles.sessOrphans}>
                  {item.unassignedCount} without an athlete
                </Text>
              ) : null}
            </View>
            <Text style={styles.chev}>›</Text>
          </Pressable>
        )}
      />
    </View>
  );
}

/** Edit one run: who it belongs to (roster record, via the picker) and its drill
 *  label. Athlete is deliberately NOT a text field any more — free text is what
 *  the roster replaced, and typing a name here would recreate the problem. */
function RunEditBody({
  run,
  onClose,
  onOpenPicker,
  onOpenDrillPicker,
}: {
  run: RunRow | null;
  onClose: () => void;
  onOpenPicker: () => void;
  onOpenDrillPicker: () => void;
}) {
  /**
   * MOUNTED ALWAYS, PRESENTED BY `visible` — like every other modal in the app.
   *
   * This one used to return null until a run was picked and then mount `<Modal
   * visible>` already open, which is the only place in src/ that did. A modal host
   * that mounts in the presented state asks UIKit to present during the same commit
   * that creates it, before the host view has been laid out — and when that
   * presentation is dropped you are left with a modal window that has no content,
   * which is invisible, swallows every touch, and cannot be dismissed by tapping the
   * backdrop because the backdrop was never laid out either.
   *
   * That is exactly what was reported: tap a run, nothing responds, and the screen is
   * frozen afterwards. It reproduced on a build from before History moved off the tab
   * bar, so the overlay change was not involved — and the five other modals on this
   * screen, all of which work, are all `visible={...}` on an always-mounted host.
   *
   * The body is guarded instead of the host, so there is nothing to read off a null
   * run while the modal is closed.
   */
  const who = run ? resolvedAthlete(run) : null;
  const drill = run ? resolvedDrill(run) : null;
  if (!run || !who || !drill) return null;
  return (
      <Pressable style={styles.rmBackdrop} onPress={onClose}>
        <Pressable style={styles.rmCard} onPress={() => {}}>
          <Text style={styles.rmTitle}>Run #{run.display_index}</Text>

          <Text style={styles.editLabel}>Athlete</Text>
          <Pressable
            onPress={onOpenPicker}
            style={({ pressed }) => [styles.athleteBtn, pressed && { opacity: 0.6 }]}
          >
            <Text style={[styles.athleteName, !who.name && styles.athleteNone]} numberOfLines={1}>
              {who.name ?? 'Unassigned'}
            </Text>
            <Text style={styles.athleteChange}>Change ›</Text>
          </Pressable>
          {who.legacy ? (
            <Text style={styles.legacyNote}>
              Old free-text tag, not linked to a roster athlete. Pick one to link it.
            </Text>
          ) : null}
          {who.archived ? <Text style={styles.legacyNote}>This athlete is archived.</Text> : null}

          <Text style={[styles.editLabel, { marginTop: 16 }]}>Drill</Text>
          <Pressable
            onPress={onOpenDrillPicker}
            style={({ pressed }) => [styles.athleteBtn, pressed && { opacity: 0.6 }]}
          >
            <Text style={[styles.athleteName, !drill.name && styles.athleteNone]} numberOfLines={1}>
              {drill.name ?? 'No drill'}
            </Text>
            <Text style={styles.athleteChange}>Change ›</Text>
          </Pressable>
          {drill.legacy ? (
            <Text style={styles.legacyNote}>
              Old free-text label, not linked to a drill record. Pick one to link it.
            </Text>
          ) : null}

          <Pressable
            onPress={onClose}
            style={({ pressed }) => [styles.rmBtn, styles.rmBtnPrimary, { marginTop: 18 }, pressed && { opacity: 0.6 }]}
          >
            <Text style={[styles.rmBtnText, styles.rmBtnPrimaryText]}>Done</Text>
          </Pressable>
        </Pressable>
      </Pressable>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.stat}>
      <Text style={styles.statVal}>{value}</Text>
      <Text style={styles.statLabel}>{label}</Text>
    </View>
  );
}

function FilterChip({
  label,
  active,
  onPress,
}: {
  label: string;
  active: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [styles.fchip, active && styles.fchipActive, pressed && { opacity: 0.6 }]}
    >
      <Text style={[styles.fchipText, active && styles.fchipTextActive]} numberOfLines={1}>
        {label}
      </Text>
    </Pressable>
  );
}

function RenameModal({
  visible,
  initial,
  dateName,
  onClose,
  onSubmit,
}: {
  visible: boolean;
  initial: string;
  dateName: string;
  onClose: () => void;
  onSubmit: (name: string) => void;
}) {
  const [text, setText] = useState(initial);
  useEffect(() => {
    if (visible) setText(initial);
  }, [visible, initial]);
  const submit = () => {
    onSubmit(text.trim());
    onClose();
  };
  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      >
        <Pressable style={styles.rmBackdrop} onPress={onClose}>
          <Pressable style={styles.rmCard} onPress={() => {}}>
            <Text style={styles.rmTitle}>Rename session</Text>
            <TextInput
              style={styles.rmInput}
              value={text}
              onChangeText={setText}
              placeholder={dateName}
              placeholderTextColor="#475569"
              autoFocus
              returnKeyType="done"
              onSubmitEditing={submit}
            />
            <Text style={styles.rmNote}>Leave empty to use the date ({dateName}).</Text>
            <View style={styles.rmActions}>
              <Pressable
                onPress={onClose}
                style={({ pressed }) => [styles.rmBtn, styles.rmBtnFill, pressed && { opacity: 0.5 }]}
              >
                <Text style={styles.rmBtnText}>Cancel</Text>
              </Pressable>
              <Pressable
                onPress={submit}
                style={({ pressed }) => [
                  styles.rmBtn,
                  styles.rmBtnFill,
                  styles.rmBtnPrimary,
                  pressed && { opacity: 0.5 },
                ]}
              >
                <Text style={[styles.rmBtnText, styles.rmBtnPrimaryText]}>Save</Text>
              </Pressable>
            </View>
          </Pressable>
        </Pressable>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  flagTag: { color: CAUTION, fontSize: 11, fontWeight: '700', marginRight: 4 },
  handTag: { color: METHOD, fontSize: 9, fontWeight: '800', marginRight: 4 },
  repToggle: { paddingVertical: 7, paddingHorizontal: 14, marginTop: -4 },
  repToggleText: { color: '#94a3b8', fontSize: 11, fontWeight: '700' },
  repRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 5,
    paddingHorizontal: 26,
  },
  repIdx: { color: '#475569', fontSize: 11, fontWeight: '800', width: 16 },
  repTime: { color: '#cbd5e1', fontSize: 14, fontVariant: ['tabular-nums'] },
  container: { flex: 1, backgroundColor: '#0e1116', paddingHorizontal: 16 },
  flex: { flex: 1 },
  headerRow: { flexDirection: 'row', alignItems: 'center', gap: 12, marginBottom: 8 },
  // A REAL BOX, not hitSlop. Slop cannot be seen, and half of it was off-screen:
  // this control sits in the top corner, so the outward half fell outside the
  // display entirely and the rest overlapped the system's back-swipe zone. A
  // padded box is 50pt of actual, on-screen, visible target.
  backBtn: { paddingVertical: 12, paddingHorizontal: 14, marginLeft: -4 },
  back: { color: INTERACTIVE, fontSize: 26, fontWeight: '700', marginTop: -4 },
  titleCol: { flexShrink: 1, flex: 1 },
  detailTitle: { color: '#fff', fontSize: 20, fontWeight: '800' },
  editHint: { color: INTERACTIVE, fontSize: 14 },
  titleSub: { color: '#64748b', fontSize: 12, marginTop: 1 },
  title: { color: '#fff', fontSize: 22, fontWeight: '800', marginBottom: 8 },
  empty: { color: '#64748b', marginTop: 24, textAlign: 'center' },
  filterRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 10 },
  fchip: {
    backgroundColor: '#161b22',
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderWidth: 1,
    borderColor: '#243042',
    maxWidth: 160,
  },
  fchipActive: { backgroundColor: '#1d4ed8', borderColor: INTERACTIVE_STRONG },
  fchipText: { color: '#cbd5e1', fontSize: 12, fontWeight: '600' },
  fchipTextActive: { color: '#fff' },
  summary: {
    flexDirection: 'row',
    backgroundColor: '#161b22',
    borderRadius: 12,
    paddingVertical: 12,
    marginBottom: 12,
  },
  stat: { flex: 1, alignItems: 'center' },
  statVal: { color: '#fff', fontSize: 18, fontWeight: '800', fontVariant: ['tabular-nums'] },
  statLabel: { color: '#64748b', fontSize: 12, marginTop: 2 },
  sessRow: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#161b22',
    borderRadius: 12,
    padding: 14,
    marginBottom: 8,
  },
  sessName: { color: '#e2e8f0', fontSize: 16, fontWeight: '700' },
  sessOrphans: { color: CAUTION, fontSize: 12, fontWeight: '700', marginTop: 2 },
  listHeader: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  sessSub: { color: '#64748b', fontSize: 13, marginTop: 2 },
  chev: { color: '#475569', fontSize: 22 },
  runRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#1f2733',
  },
  runLeft: { maxWidth: 150 },
  runLeftTop: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  runIdx: { color: '#64748b', width: 32, fontVariant: ['tabular-nums'] },
  runMode: { color: '#94a3b8', fontWeight: '700' },
  runTags: { color: '#94a3b8', fontSize: 11, marginTop: 2 },
  runTagsEmpty: { color: '#3b4759' },
  runTagsLegacy: { color: '#7a6a4a', fontStyle: 'italic' },
  editLabel: { color: '#94a3b8', fontSize: 13, fontWeight: '700', marginBottom: 6 },
  athleteBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    backgroundColor: '#0b0e13',
    borderRadius: 10,
    paddingVertical: 12,
    paddingHorizontal: 12,
    borderWidth: 1,
    borderColor: '#243042',
  },
  athleteName: { color: '#fff', fontSize: 16, fontWeight: '700', flex: 1 },
  athleteNone: { color: '#64748b', fontWeight: '600' },
  athleteChange: { color: INTERACTIVE, fontSize: 13, fontWeight: '700' },
  legacyNote: { color: EDITED, fontSize: 11, lineHeight: 16, marginTop: 6 },
  chipWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  customDrill: { color: '#64748b', fontSize: 11, marginTop: 8 },
  runM2: { alignItems: 'flex-end', marginRight: 10 },
  runSplits: { color: '#64748b', fontSize: 13, fontVariant: ['tabular-nums'] },
  runUnreliable: { color: CAUTION, fontWeight: '700' },
  runConf: { color: ACCURACY, fontSize: 10, fontWeight: '700', marginTop: 1, fontVariant: ['tabular-nums'] },
  runConfDim: { color: '#475569', fontSize: 10, marginTop: 1 },
  runTotal: { color: '#fff', fontSize: 16, fontWeight: '800', fontVariant: ['tabular-nums'] },
  // THE CLUSTER STOPS STEALING ITS OWN TAPS. Four glyphs sat in a 22pt box with
  // 8pt of slop each — so every icon's touch area overlapped its neighbours', and
  // which one you got was decided by the responder order rather than by where the
  // finger landed. Real padding instead, and the slop is gone from the call sites:
  // a 45pt box that does not reach into the next control is worth more than a
  // nominally larger one that does.
  rowIcon: { paddingHorizontal: 11, paddingVertical: 13 },
  shareGlyph: { color: INTERACTIVE, fontSize: 16, fontWeight: '800' },
  playGlyph: { color: INTERACTIVE, fontSize: 14, fontWeight: '800' },
  clipShareGlyph: { color: INTERACTIVE, fontSize: 15, fontWeight: '800' },
  backdatedTag: {
    color: EDITED,
    fontSize: 10,
    fontWeight: '700',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: EDITED,
    borderRadius: 4,
    paddingHorizontal: 4,
    paddingVertical: 1,
  },
  delText: { color: DESTRUCTIVE, fontSize: 16, fontWeight: '800' },
  headerShare: {
    backgroundColor: '#1f2937',
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderWidth: 1,
    borderColor: '#374151',
  },
  headerShareText: { color: '#e2e8f0', fontSize: 13, fontWeight: '700' },
  rmBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.6)',
    justifyContent: 'center',
    paddingHorizontal: 20,
  },
  rmCard: { backgroundColor: '#161b22', borderRadius: 16, padding: 18 },
  rmTitle: { color: '#fff', fontSize: 17, fontWeight: '800', marginBottom: 12 },
  rmInput: {
    backgroundColor: '#0b0e13',
    color: '#fff',
    fontSize: 16,
    borderRadius: 10,
    paddingVertical: 10,
    paddingHorizontal: 12,
  },
  rmNote: { color: '#64748b', fontSize: 11, marginTop: 8 },
  rmActions: { flexDirection: 'row', gap: 10, marginTop: 16 },
  // NO `flex: 1` IN THE BASE. In a ROW that splits the width; in a COLUMN it means
  // flexBasis 0 on the main axis, so the button's height collapses to its padding and
  // the label is clipped out of it — a blue box with no text. This style was written
  // for the rename footer row (d284d05) and reused for the run editor's Done button
  // (271b22b), which is a column child. The same shape as 9428397, where a row style
  // reused in a column made a rename field invisible.
  //
  // The row usages ask for the split explicitly now, and the base is safe anywhere.
  rmBtn: { backgroundColor: '#243042', borderRadius: 10, paddingVertical: 12, alignItems: 'center' },
  rmBtnFill: { flex: 1 },
  rmBtnText: { color: '#cbd5e1', fontWeight: '700' },
  rmBtnPrimary: { backgroundColor: '#2563eb' },
  rmBtnPrimaryText: { color: '#fff' },
});
