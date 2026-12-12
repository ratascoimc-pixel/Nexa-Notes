
import { useEffect, useRef, useState } from 'react';
import { Alert, AppState, PermissionsAndroid, Platform, Pressable, SafeAreaView, ScrollView, StyleSheet, Text, View } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';
import { router } from 'expo-router';
import { AudioModule, RecordingPresets, setAudioModeAsync, useAudioRecorder, useAudioRecorderState } from 'expo-audio';
import { BrandHeader } from '../components/BrandHeader';
import { colors, radii } from '../constants/theme';
import { saveRecording } from '../lib/store';

// Rotate well before a single segment can approach the transcription upload limit.
// To the user this remains one continuous recording.
const SEGMENT_MS = 8 * 60 * 1000;
const recorderOptions = RecordingPresets.HIGH_QUALITY;
const WAVE_BASE = [20, 34, 48, 29, 58, 38, 66, 42, 25, 52, 35, 61, 30, 47, 24, 55, 36, 46];

export default function Home() {
  const onNativeFinish = useRef<(url: string) => void>(() => {});
  const recorder = useAudioRecorder(recorderOptions, (status) => {
    if (status.isFinished && status.url) onNativeFinish.current(status.url);
  });
  const state = useAudioRecorderState(recorder, 250);
  const [active, setActive] = useState(false);
  const [paused, setPaused] = useState(false);
  const [interrupted, setInterrupted] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [busy, setBusy] = useState(false);
  const [appState, setAppState] = useState(AppState.currentState);
  const working = useRef(false);
  const segmentsRef = useRef<string[]>([]);
  const session = useRef({ startedAt: 0, durationMs: 0, segmentDurationMs: 0, finished: false });

  useEffect(() => {
    const subscription = AppState.addEventListener('change', setAppState);
    return () => subscription.remove();
  }, []);

  useEffect(() => {
    if (active && state.canRecord && !session.current.finished) {
      session.current.segmentDurationMs = state.durationMillis;
      setElapsed(session.current.durationMs + state.durationMillis);
    }
  }, [active, state.canRecord, state.durationMillis]);

  useEffect(() => {
    // Android requires the app to be visible to start a microphone service.
    // Keep the current audio file open while the phone is locked.
    if (active && !paused && appState === 'active' && state.durationMillis >= SEGMENT_MS) {
      void rotateSegment();
    }
  }, [active, paused, appState, state.durationMillis]);

  async function rotateSegment() {
    if (working.current || session.current.finished || AppState.currentState !== 'active') return;
    working.current = true;
    setBusy(true);
    try {
      const { durationMillis, isRecording } = recorder.getStatus();
      if (!isRecording || durationMillis < SEGMENT_MS) return;
      await recorder.stop();
      if (recorder.uri) segmentsRef.current.push(recorder.uri);
      session.current.durationMs += durationMillis;
      session.current.segmentDurationMs = 0;
      await recorder.prepareToRecordAsync(recorderOptions);
      recorder.record();
    } catch (e: any) {
      session.current.finished = true;
      setInterrupted(true);
      Alert.alert('Recording interrupted', 'Tap Stop & Save to keep the audio already captured.' + (e?.message ? ` ${e.message}` : ''));
    } finally {
      working.current = false;
      setBusy(false);
    }
  }

  async function start() {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    try {
      const permission = await AudioModule.requestRecordingPermissionsAsync();
      if (!permission.granted) throw new Error('NOTZ needs microphone access to record.');
      if (Platform.OS === 'android' && Number(Platform.Version) >= 33) {
        const notifications = PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS;
        if (!await PermissionsAndroid.check(notifications)) {
          await PermissionsAndroid.request(notifications);
        }
      }
      await setAudioModeAsync({
        allowsRecording: true,
        playsInSilentMode: true,
        shouldPlayInBackground: true,
        allowsBackgroundRecording: true,
      });
      await recorder.prepareToRecordAsync(recorderOptions);
      recorder.record();
      segmentsRef.current = [];
      session.current = { startedAt: Date.now(), durationMs: 0, segmentDurationMs: 0, finished: false };
      setInterrupted(false);
      setElapsed(0);
      setPaused(false);
      setActive(true);
    } catch (e: any) {
      Alert.alert('Could not start recording', e?.message || 'Unknown recording error.');
    } finally {
      working.current = false;
      setBusy(false);
    }
  }

  function togglePause() {
    if (working.current || session.current.finished) return;
    if (paused) recorder.record();
    else recorder.pause();
    setPaused(!paused);
  }

  // A tap on the Android recording notification's Stop action finalizes
  // the native file before JavaScript receives the completion event.
  onNativeFinish.current = (url) => {
    const current = session.current;
    if (!active || working.current || current.finished || url !== recorder.uri) return;
    current.durationMs += current.segmentDurationMs;
    setInterrupted(true);
    segmentsRef.current.push(url);
    current.finished = true;
    void stop();
  };

  async function stop() {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    const current = session.current;
    try {
      if (!current.finished) {
        const { durationMillis } = recorder.getStatus();
        await recorder.stop();
        if (recorder.uri) segmentsRef.current.push(recorder.uri);
        current.durationMs += durationMillis;
        current.finished = true;
      }
      if (!segmentsRef.current.length) throw new Error('No audio file was created.');

      const id = `rec_${current.startedAt}`;
      const createdAt = new Date(current.startedAt);
      const directory = `${FileSystem.documentDirectory}notz-audio/`;
      await FileSystem.makeDirectoryAsync(directory, { intermediates: true });
      for (let index = 0; index < segmentsRef.current.length; index += 1) {
        const uri = segmentsRef.current[index];
        const destination = `${directory}${id}-${index + 1}.m4a`;
        if (uri === destination) continue;
        await FileSystem.moveAsync({ from: uri, to: destination });
        segmentsRef.current[index] = destination;
      }
      await saveRecording({
        id,
        title: `Recording ${createdAt.toLocaleString()}`,
        createdAt: createdAt.toISOString(),
        durationMs: current.durationMs,
        segmentUris: [...segmentsRef.current],
        status: 'recorded',
      });
      setActive(false);
      setPaused(false);
      segmentsRef.current = [];
      setElapsed(current.durationMs);
      if (AppState.currentState === 'active') router.push(`/recording/${id}`);
    } catch (e: any) {
      Alert.alert('Could not save recording', e?.message || 'Unknown save error.');
    } finally {
      working.current = false;
      setBusy(false);
    }
  }

  const sec = Math.floor(elapsed / 1000);
  const time = `${String(Math.floor(sec / 3600)).padStart(2, '0')}:${String(Math.floor((sec % 3600) / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;
  const pulse = Math.floor(elapsed / 250);

  return (
    <SafeAreaView style={s.safe}>
      <ScrollView contentContainerStyle={s.root} showsVerticalScrollIndicator={false}>
        <BrandHeader />

        <View style={s.recordCard}>
          <View style={s.statusRow}>
            <View style={[s.statusDot, active && !paused && !interrupted && s.statusDotLive]} />
            <Text style={s.label}>{active ? (interrupted ? 'STOPPED' : paused ? 'PAUSED' : 'RECORDING') : 'READY TO RECORD'}</Text>
          </View>
          <Text style={s.timer}>{time}</Text>
          <Text style={s.hint}>
            {interrupted && active
              ? 'Save the audio already captured.'
              : active
              ? 'Recording continues when the screen locks or you switch apps.'
              : 'Record until you press Stop. There is no 10-minute recording limit.'}
          </Text>

          <View style={s.wave} accessibilityLabel="Recording waveform">
            {WAVE_BASE.map((base, index) => {
              const moving = active && !paused && !interrupted;
              const bump = moving ? ((index + pulse) % 4) * 5 : 0;
              const height = moving ? Math.min(72, base + bump) : 4;
              return <View key={index} style={[s.waveBar, { height }]} />;
            })}
          </View>

          <Pressable
            style={[s.recordButton, active && s.stopButton, busy && s.disabled]}
            onPress={active ? stop : start}
            disabled={busy}
          >
            <View style={[s.recordInner, active && s.stopInner]}>
              <Text style={s.recordGlyph}>{active ? '■' : '●'}</Text>
            </View>
          </Pressable>
          <Text style={s.recordCaption}>{active ? (busy ? 'SAVING…' : 'STOP & SAVE') : 'NEW RECORDING'}</Text>

          {active && !interrupted ? (
            <Pressable style={s.pauseButton} onPress={togglePause} disabled={busy}>
              <Text style={s.pauseText}>{paused ? 'RESUME RECORDING' : 'PAUSE RECORDING'}</Text>
            </Pressable>
          ) : null}
        </View>

        <View style={s.quickRow}>
          <QuickAction title="Library" subtitle="All notes" onPress={() => router.push('/library')} />
          <QuickAction title="Outlines" subtitle="Organized" onPress={() => router.push('/library?filter=Outlines')} />
          <QuickAction title="Export" subtitle="PDFs" onPress={() => router.push('/library?filter=Study%20Notes')} />
        </View>

        <Pressable style={s.libraryCard} onPress={() => router.push('/library')}>
          <View>
            <Text style={s.libraryEyebrow}>MY NOTES</Text>
            <Text style={s.libraryTitle}>Recordings & organized notes</Text>
            <Text style={s.libraryText}>Open transcripts, study notes, outlines and saved PDFs.</Text>
          </View>
          <Text style={s.arrow}>›</Text>
        </Pressable>
      </ScrollView>
    </SafeAreaView>
  );
}

function QuickAction({ title, subtitle, onPress }: { title: string; subtitle: string; onPress: () => void }) {
  return (
    <Pressable style={s.quickCard} onPress={onPress}>
      <Text style={s.quickTitle}>{title}</Text>
      <Text style={s.quickSubtitle}>{subtitle}</Text>
    </Pressable>
  );
}

const s = StyleSheet.create({
  safe: { flex: 1, backgroundColor: colors.background },
  root: { padding: 20, paddingBottom: 42, backgroundColor: colors.background, flexGrow: 1 },
  recordCard: {
    marginTop: 22,
    backgroundColor: colors.surface,
    borderRadius: radii.large,
    borderWidth: 1,
    borderColor: colors.borderSoft,
    paddingHorizontal: 22,
    paddingVertical: 24,
    alignItems: 'center',
  },
  statusRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  statusDot: { width: 8, height: 8, borderRadius: 4, backgroundColor: colors.textDim },
  statusDotLive: { backgroundColor: colors.goldBright },
  label: { fontSize: 11, letterSpacing: 2.1, color: colors.goldBright, fontWeight: '900' },
  timer: { fontSize: 46, fontWeight: '900', color: colors.text, marginTop: 12, letterSpacing: 1 },
  hint: { textAlign: 'center', color: colors.textMuted, lineHeight: 20, marginTop: 8, maxWidth: 335, fontSize: 13 },
  wave: { height: 86, width: '100%', flexDirection: 'row', gap: 5, justifyContent: 'center', alignItems: 'center', marginTop: 8 },
  waveBar: { width: 4, borderRadius: 4, backgroundColor: colors.gold },
  recordButton: {
    width: 92,
    height: 92,
    borderRadius: 46,
    backgroundColor: colors.gold,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 4,
    borderWidth: 7,
    borderColor: colors.goldSoft,
  },
  stopButton: { backgroundColor: colors.goldBright },
  recordInner: { width: 58, height: 58, borderRadius: 29, backgroundColor: colors.backgroundAlt, alignItems: 'center', justifyContent: 'center' },
  stopInner: { borderRadius: 17 },
  recordGlyph: { color: colors.goldBright, fontSize: 27, lineHeight: 31 },
  recordCaption: { color: colors.text, fontWeight: '900', letterSpacing: 1.4, marginTop: 12, fontSize: 12 },
  pauseButton: { marginTop: 16, paddingVertical: 11, paddingHorizontal: 18, borderRadius: radii.pill, backgroundColor: colors.surfaceSoft, borderWidth: 1, borderColor: colors.border },
  pauseText: { color: colors.goldBright, fontWeight: '800', letterSpacing: 0.8, fontSize: 11 },
  disabled: { opacity: 0.55 },
  quickRow: { flexDirection: 'row', gap: 10, marginTop: 16 },
  quickCard: { flex: 1, minHeight: 78, backgroundColor: colors.surfaceRaised, borderRadius: radii.medium, borderWidth: 1, borderColor: colors.borderSoft, padding: 13, justifyContent: 'center' },
  quickTitle: { color: colors.text, fontWeight: '900', fontSize: 14 },
  quickSubtitle: { color: colors.goldBright, marginTop: 4, fontSize: 11, fontWeight: '700' },
  libraryCard: { marginTop: 16, backgroundColor: colors.surface, borderRadius: radii.large, borderWidth: 1, borderColor: colors.border, padding: 19, flexDirection: 'row', alignItems: 'center' },
  libraryEyebrow: { color: colors.goldBright, letterSpacing: 1.8, fontSize: 10, fontWeight: '900' },
  libraryTitle: { color: colors.text, fontSize: 17, fontWeight: '900', marginTop: 5 },
  libraryText: { color: colors.textMuted, marginTop: 5, lineHeight: 18, paddingRight: 22, fontSize: 12 },
  arrow: { color: colors.goldBright, fontSize: 34, marginLeft: 'auto' },
});
