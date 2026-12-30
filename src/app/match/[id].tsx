import { router, useLocalSearchParams } from 'expo-router';
import { useVideoPlayer, VideoView } from 'expo-video';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { courtMap, defaultCorners } from '../../analysis/court';
import { cornersInBox, snapshotAt, stateAt, type OverlayData } from '../../analysis/overlay';
import { clearVideos, deleteMatch, getMatch, getOverlay, saveRallies, setOverlayVideo, type MatchRecord } from '../../db/matches';
import { editRally, otherSide, sideLabel } from '../../engine/scoring';
import { confirmLater, describeAccuracy, needsCheck, suggestionAccuracy, swapPoint } from '../../engine/confirm';
import { describeMatch, formatClock, gameScores, resultLine } from '../../engine/format';
import { longestRun, progression, rallyStats } from '../../engine/stats';
import { Button, Card, Label, Stat } from '../../components/ui';
import { MatchOverlay } from '../../components/MatchOverlay';
import { buildAss } from '../../export/ass';
import { cancelExport, canExportAnalysisOnDevice, canExportOnDevice, canExportRalliesOnDevice, exportAnalysisVideo, exportRallyVideo, exportVideoWithOverlay, type RallyVideoKind } from '../../export/nativeExport';
import { canUse, showMark, usePro } from '../../pro';
import { ProTeaser } from '../../components/ProTeaser';
import { SaveToPhotos } from '../../components/SaveToPhotos';
import { baseName, shareGameData, shareOverlayFile, shareVideoFile } from '../../export/shareFiles';
import { analysisVideoUriFor, extensionOf, fileBytes, fileExists, formatBytes, keepFile, removeFile, shuttleLogUriFor, videosFolderStats } from '../../export/storage';
import * as Sharing from 'expo-sharing';
import { ScoreChart } from '../../components/ScoreChart';
import { ShotList } from '../../components/ShotList';
import { EXPERIMENTS, HIDE_EMPTY_SHUTTLE } from '../../config';
import { colors } from '../../theme';

/** How many of the longest rallies the highlights video takes (plus the starred ones). */
const HIGHLIGHT_LONGEST = 5;

export default function MatchReview() {
  const insets = useSafeAreaInsets();
  const { id, export: autoExport } = useLocalSearchParams<{ id: string; export?: string }>();
  const [match, setMatch] = useState<MatchRecord | null>(null);
  const reload = useCallback(() => { getMatch(id).then(setMatch); }, [id]);
  useEffect(reload, [reload]);

  // Once the overlay has been drawn into a new video, that is the one to play.
  // The file the game says it has may not be on the phone (it was deleted, or the app's data was cleared): say so instead of showing a player that cannot play
  const playUri = match?.overlayVideoUri ?? match?.videoUri ?? null;
  const videoMissing = !!playUri && !fileExists(playUri);
  const player = useVideoPlayer(videoMissing ? null : playUri);

  // The overlay saved while recording is drawn over the video again, in step with the playback time.
  const { width: screenW } = useWindowDimensions();
  const [overlay, setOverlay] = useState<OverlayData | null>(null);
  const [showOverlay, setShowOverlay] = useState(true);
  const [playMs, setPlayMs] = useState(0);
  const [exporting, setExporting] = useState<number | null>(null); // null = not exporting, else 0..1
  const [exportError, setExportError] = useState<string | null>(null);
  // The rally-analysis video (phase C): progress 0..1 while it is made, the rally chosen (0 = whole game), the result.
  const pro = usePro();
  const [analysis, setAnalysis] = useState<number | null>(null);
  const [analysisRally, setAnalysisRally] = useState(1);
  const [analysisMade, setAnalysisMade] = useState<{ uri: string; notes: string[]; what: string } | null>(null);
  const [analysisError, setAnalysisError] = useState<string | null>(null);
  // Rally-only and highlight videos: progress 0..1 while one is made, the result, a problem
  const [rallyVideo, setRallyVideo] = useState<number | null>(null);
  const [rallyMade, setRallyMade] = useState<{ uri: string; what: string; seconds: number; skipped: number[]; heardSound: boolean } | null>(null);
  const [rallyError, setRallyError] = useState<string | null>(null);
  useEffect(() => { getOverlay(id).then(setOverlay); }, [id]);

  // Makes the video with the overlay drawn into it. Used by the button and, right after a game, automatically.
  const startExport = useCallback(async (andShare: boolean) => {
    if (!match?.videoUri || !overlay) return;
    setExportError(null);
    setExporting(0);
    try {
      const duration = match.durationMs ?? ((match.state.rallies[match.state.rallies.length - 1]?.endMs ?? 0) + 5000);
      const made = await exportVideoWithOverlay({
        videoUri: match.videoUri,
        input: { config: match.state.config, rallies: match.state.rallies, overlay, durationMs: duration, hideEmptyShuttle: HIDE_EMPTY_SHUTTLE, mark: showMark(pro) },
        name: baseName(match.videoUri),
        fps: 30,
        onProgress: setExporting,
      });
      const kept = keepFile(made, `${match.id}-overlay.${extensionOf(made, 'mp4')}`);
      await setOverlayVideo(match.id, kept);
      setExporting(null);
      reload();
      if (andShare) await Sharing.shareAsync(kept, { mimeType: 'video/mp4', dialogTitle: 'Game video with overlay' });
    } catch (e) {
      setExporting(null);
      const message = e instanceof Error ? e.message : String(e);
      if (!message.includes('cancelled')) setExportError(message);
    }
  }, [match, overlay, reload, pro]);

  // The clean copy is used when there is one: the other video has the score and tags drawn into it.
  const startAnalysis = useCallback(async (rallyNumber: number) => {
    if (!match) return;
    const clean = analysisVideoUriFor(match.id);
    const videoUri = fileExists(clean) ? clean : match.videoUri;
    if (!videoUri) return;
    const timed = match.state.rallies.filter((r) => r.startMs != null && r.endMs != null);
    const r = rallyNumber > 0 ? timed[rallyNumber - 1] : undefined;
    setAnalysisError(null);
    setAnalysisMade(null);
    setAnalysis(0);
    try {
      const made = await exportAnalysisVideo({
        videoUri, match, overlay,
        // clean copies recorded before they had sound take it from the main video (same start, same clock)
        soundUri: videoUri !== match.videoUri ? match.videoUri : null,
        // without a clean copy, the video has the app's overlay drawn in already: no second set of rings on it
        bakedOverlay: videoUri !== clean,
        from: r ? Math.max(0, r.startMs! / 1000 - 2) : 0,
        to: r ? r.endMs! / 1000 + 2 : 0,
        onProgress: setAnalysis,
      });
      const name = r ? `${match.id}-analysis-rally${rallyNumber}.mp4` : `${match.id}-analysis.mp4`;
      setAnalysisMade({ uri: keepFile(made.uri, name), notes: made.notes, what: r ? `rally ${rallyNumber}` : 'the whole game' });
      setAnalysis(null);
    } catch (e) {
      setAnalysis(null);
      const message = e instanceof Error ? e.message : String(e);
      if (!message.includes('cancelled')) setAnalysisError(message);
    }
  }, [match, overlay]);

  // From the video with the score drawn in when there is one, else the original. Its sound is the recording's.
  const startRallyVideo = useCallback(async (kind: RallyVideoKind) => {
    if (!match) return;
    const videoUri = match.overlayVideoUri ?? match.videoUri;
    if (!videoUri) return;
    setRallyError(null);
    setRallyMade(null);
    setRallyVideo(0);
    try {
      const made = await exportRallyVideo({ videoUri, match, overlay, kind, mark: showMark(pro), onProgress: setRallyVideo });
      const name = `${match.id}-${kind.mode}.mp4`;
      setRallyMade({ uri: keepFile(made.uri, name), what: kind.mode === 'rallies' ? 'Rallies only' : 'Highlights', seconds: made.seconds, skipped: made.skipped, heardSound: made.heardSound });
      setRallyVideo(null);
    } catch (e) {
      setRallyVideo(null);
      const message = e instanceof Error ? e.message : String(e);
      if (!message.includes('cancelled')) setRallyError(message);
    }
  }, [match, overlay, pro]);

  const autoStarted = useRef(false);
  useEffect(() => {
    if (autoExport === '1' && canExportOnDevice && match?.videoUri && overlay && !match.overlayVideoUri && exporting === null && !autoStarted.current) {
      autoStarted.current = true;
      startExport(false);
    }
  }, [autoExport, match, overlay, exporting, startExport]);
  useEffect(() => {
    const timer = setInterval(() => setPlayMs(player.currentTime * 1000), 200);
    return () => clearInterval(timer);
  }, [player]);

  if (!match) return <View style={{ flex: 1, backgroundColor: colors.bg }} />;
  const { state } = match;
  const stats = rallyStats(state);
  const run = longestRun(state);

  const flip = async (i: number) => {
    const r = state.rallies[i];
    // an automatic point that was waiting for a check: swapping it answers the check (and still counts as the camera being wrong)
    const next = r.source === 'auto' && r.confirm && needsCheck(r)
      ? swapPoint(state, i)
      : editRally(state, i, { winner: otherSide(r.winner), source: 'manual' });
    await saveRallies(match.id, next.rallies);
    reload();
  };
  // picked for the highlights video
  const toggleStar = async (i: number) => {
    const next = editRally(state, i, { starred: !state.rallies[i].starred });
    await saveRallies(match.id, next.rallies);
    reload();
  };
  const confirmRally = async (i: number) => {
    const next = confirmLater(state, i);
    if (next === state) return;
    await saveRallies(match.id, next.rallies);
    reload();
  };
  const jump = (ms?: number) => {
    if (match.videoUri && ms != null) { player.currentTime = ms / 1000; player.play(); }
  };
  const remove = async () => {
    removeFile(match.videoUri);
    removeFile(match.overlayVideoUri);
    removeFile(analysisVideoUriFor(match.id));
    await deleteMatch(match.id);
    router.back();
  };
  const hasVideo = !!match.videoUri && !videoMissing;
  const gamesFolder = videoMissing ? videosFolderStats() : null;
  const videoBytes = fileBytes(match.videoUri) + (match.overlayVideoUri && match.overlayVideoUri !== match.videoUri ? fileBytes(match.overlayVideoUri) : 0);
  const deleteVideo = () =>
    Alert.alert('Delete the video?', 'The video file is removed from this phone. The score and stats stay.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete video',
        style: 'destructive',
        onPress: async () => {
          removeFile(match.videoUri);
          removeFile(match.overlayVideoUri);
          await clearVideos(match.id);
          reload();
        },
      },
    ]);

  return (
    <ScrollView contentContainerStyle={{ paddingTop: insets.top + 12, paddingHorizontal: 16, paddingBottom: insets.bottom + 24, gap: 12 }}>
      <Pressable onPress={() => router.back()}><Text style={s.back}>‹ Back</Text></Pressable>
      <View>
        <Text style={s.title}>{describeMatch(state)}</Text>
        <Text style={s.muted}>{new Date(match.createdAt).toLocaleString()}{match.venueName ? ` · ${match.venueName}` : ''} · {state.config.training ? 'Training' : resultLine(state)} {!state.config.training && state.config.bestOf > 1 ? `(${gameScores(state)})` : ''}</Text>
      </View>

      {videoMissing && (
        <Card style={{ gap: 6, borderColor: colors.amber }}>
          <Label>The video is not on this phone</Label>
          <Text style={s.muted}>The score and stats for this game are kept, but its video file cannot be found. It was deleted, or the app's files were cleared (deleting the app, or installing a copy signed differently over it, does that).</Text>
          <Text style={s.muted}>Looked for: {baseName(playUri!)}. The games folder holds {gamesFolder?.count ?? 0} video file{gamesFolder?.count === 1 ? '' : 's'}. You can see it in the Files app under On My iPhone, RallyCam.</Text>
        </Card>
      )}

      {hasVideo && overlay && !match.overlayVideoUri ? (
        <>
          <Pressable onPress={() => setShowOverlay((v) => !v)} accessibilityRole="button">
            <Text style={s.toggle}>Overlay: {showOverlay ? 'on' : 'off'} (tap to switch)</Text>
          </Pressable>
          {(() => {
            const boxW = screenW - 32;
            const canvasW = 780;
            const canvasH = canvasW / overlay.frameAspect;
            const k = boxW / canvasW;
            const { A, B } = state.config.players;
            const names = [...A, ...B];
            const nNear = A.length;
            const snap = snapshotAt(overlay.snapshots, playMs);
            const colorOf = (i: number) => (i < nNear ? colors.near[i] : colors.far[i - nNear]);
            const map = courtMap(cornersInBox(overlay.corners ?? defaultCorners(1, 1), canvasW, canvasH));
            return (
              <View style={{ width: boxW, height: boxW / overlay.frameAspect, borderRadius: 14, overflow: 'hidden', backgroundColor: '#000' }}>
                <VideoView player={player} style={StyleSheet.absoluteFill} nativeControls contentFit="contain" />
                {showOverlay && (
                  <View pointerEvents="none" style={{ position: 'absolute', left: 0, top: 0, width: canvasW, height: canvasH, transformOrigin: 'top left', transform: [{ scale: k }] }}>
                    <MatchOverlay
                      width={canvasW}
                      height={canvasH}
                      inset={{ l: 12, r: 12, t: 10, b: 12 }}
                      map={map}
                      tracks={snap?.tracks ?? []}
                      tagFor={(tid) => { const p = snap?.assign[tid] ?? tid; return { name: names[p] ?? '', color: colorOf(p) }; }}
                      state={stateAt(state.config, state.rallies, playMs)}
                      distanceRows={names.map((name, i) => ({ name, color: colorOf(i), metres: snap?.dist[i] ?? null }))}
                      shuttle={snap?.shuttle ?? null}
                      hideEmptyShuttle={HIDE_EMPTY_SHUTTLE}
                      mapTop={10}
                    />
                  </View>
                )}
              </View>
            );
          })()}
        </>
      ) : hasVideo ? (
        <VideoView player={player} style={overlay ? { width: screenW - 32, aspectRatio: overlay.frameAspect, borderRadius: 14, backgroundColor: '#000' } : s.video} nativeControls contentFit="contain" />
      ) : videoMissing ? null : (
        <Card><Text style={s.muted}>No video was saved for this match.</Text></Card>
      )}

      {hasVideo && overlay && canExportOnDevice && (
        <Card style={{ gap: 8 }}>
          <Label>Video with the overlay</Label>
          {exporting != null ? (
            <>
              <Text style={s.muted}>Drawing the overlay into the video. Keep the app open. A long game takes a few minutes.</Text>
              <View style={s.barBack}><View style={[s.barFill, { width: `${Math.round(exporting * 100)}%` }]} /></View>
              <Text style={s.muted}>{Math.round(exporting * 100)}%</Text>
              <Button kind="ghost" label="Cancel" onPress={() => cancelExport()} />
            </>
          ) : match.overlayVideoUri ? (
            <>
              <Text style={s.muted}>The overlay is part of this video.{match.overlayVideoUri !== match.videoUri ? ' The original video without it is kept too.' : ''}</Text>
              <Button label="Share video with overlay" onPress={() => Sharing.shareAsync(match.overlayVideoUri!, { mimeType: 'video/mp4', dialogTitle: 'Game video with overlay' }).catch(() => {})} />
              <SaveToPhotos uri={match.overlayVideoUri!} />
            </>
          ) : (
            <>
              <Text style={s.muted}>Makes a new 30 frames per second video with the overlay drawn into it.</Text>
              <Button label="Save video with overlay" onPress={() => analysis == null && startExport(true)} />
            </>
          )}
          {exportError && <Text style={[s.muted, { color: colors.red }]}>Could not make it: {exportError}. The original video and the in-app overlay are still here.</Text>}
        </Card>
      )}

      {hasVideo && canExportRalliesOnDevice && !state.config.training && state.rallies.length > 0 && !canUse('rallyVideos', pro) && <ProTeaser feature="rallyVideos" />}
      {hasVideo && canExportRalliesOnDevice && !state.config.training && state.rallies.length > 0 && canUse('rallyVideos', pro) && (() => {
        const starred = state.rallies.map((r, i) => (r.starred ? i + 1 : 0)).filter(Boolean);
        const busy = exporting != null || analysis != null;
        return (
          <Card style={{ gap: 8 }}>
            <Label>Rally videos</Label>
            {rallyVideo != null ? (
              <>
                <Text style={s.muted}>{rallyVideo < 0.05 ? 'Finding where each rally starts…' : 'Cutting out the time between rallies. Keep the app open.'}</Text>
                <View style={s.barBack}><View style={[s.barFill, { width: `${Math.round(rallyVideo * 100)}%` }]} /></View>
                <Text style={s.muted}>{Math.round(rallyVideo * 100)}%</Text>
                <Button kind="ghost" label="Cancel" onPress={() => cancelExport()} />
              </>
            ) : (
              <>
                <Text style={s.muted}>
                  Rallies only: the game with the time between rallies cut out. Highlights: the {HIGHLIGHT_LONGEST} longest rallies{starred.length ? ` and the ${starred.length} you starred` : ''} (tap ☆ on a point below to add it).
                </Text>
                <View style={{ flexDirection: 'row', gap: 8 }}>
                  <Button label="Rallies only" style={{ flex: 1 }} onPress={() => !busy && startRallyVideo({ mode: 'rallies' })} />
                  <Button kind="ghost" label="Highlights" style={{ flex: 1 }} onPress={() => !busy && startRallyVideo({ mode: 'highlights', longest: HIGHLIGHT_LONGEST, picked: starred })} />
                </View>
                {busy && <Text style={s.muted}>Wait for the other video to finish first.</Text>}
              </>
            )}
            {rallyMade && rallyVideo == null && (
              <>
                <Text style={s.muted}>
                  {rallyMade.what}: {formatClock(rallyMade.seconds * 1000)} long.
                  {rallyMade.skipped.length ? ` Left out (no end time): point${rallyMade.skipped.length > 1 ? 's' : ''} ${rallyMade.skipped.join(', ')}.` : ''}
                </Text>
                <Button label="Share" onPress={() => Sharing.shareAsync(rallyMade.uri, { mimeType: 'video/mp4', dialogTitle: rallyMade.what }).catch(() => {})} />
                <SaveToPhotos key={rallyMade.uri} uri={rallyMade.uri} />
              </>
            )}
            {rallyError && <Text style={[s.muted, { color: colors.red }]}>Could not make it: {rallyError}</Text>}
          </Card>
        );
      })()}

      {hasVideo && canExportAnalysisOnDevice && !canUse('analysisVideo', pro) && <ProTeaser feature="analysisVideo" />}
      {hasVideo && canExportAnalysisOnDevice && canUse('analysisVideo', pro) && (() => {
        const timedRallies = state.rallies.filter((r) => r.startMs != null && r.endMs != null).length;
        const rallyShown = Math.min(Math.max(1, analysisRally), Math.max(1, timedRallies));
        const busy = exporting != null;
        return (
          <Card style={{ gap: 8 }}>
            <Label>Rally analysis video</Label>
            {analysis != null ? (
              <>
                <Text style={s.muted}>{analysis < 0.02 ? 'Working out the shots, the 3D flights and the hits in the sound…' : 'Drawing the analysis around each frame. Keep the app open.'}</Text>
                <View style={s.barBack}><View style={[s.barFill, { width: `${Math.round(analysis * 100)}%` }]} /></View>
                <Text style={s.muted}>{Math.round(analysis * 100)}%</Text>
                <Button kind="ghost" label="Cancel" onPress={() => cancelExport()} />
              </>
            ) : (
              <>
                <Text style={s.muted}>
                  The video with a 3D view of each shot's flight, a top view, the shot's height, speed and net clearance, and the sound with the hits marked.
                  {fileExists(analysisVideoUriFor(match.id)) ? ' Made from the clean copy.' : ' There is no clean copy of this game, so the score and tags drawn into the video show too.'}
                  {overlay?.corners ? '' : ' The court was not set for this game, so there is no 3D view.'}
                </Text>
                {timedRallies > 0 && (
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                    <Button kind="ghost" label="‹" onPress={() => setAnalysisRally(Math.max(1, rallyShown - 1))} />
                    <Text style={[s.muted, { flex: 1, textAlign: 'center' }]}>Rally {rallyShown} of {timedRallies}</Text>
                    <Button kind="ghost" label="›" onPress={() => setAnalysisRally(Math.min(timedRallies, rallyShown + 1))} />
                  </View>
                )}
                <View style={{ flexDirection: 'row', gap: 8 }}>
                  {timedRallies > 0 && <Button label={`Make rally ${rallyShown}`} style={{ flex: 1 }} onPress={() => !busy && startAnalysis(rallyShown)} />}
                  <Button kind="ghost" label="Make whole game" style={{ flex: 1 }} onPress={() => !busy && startAnalysis(0)} />
                </View>
                {busy && <Text style={s.muted}>Wait for the overlay video to finish first.</Text>}
              </>
            )}
            {analysisMade && analysis == null && (
              <>
                <Text style={s.muted}>Made for {analysisMade.what}.{analysisMade.notes.length ? ` ${analysisMade.notes.join(' ')}` : ''}</Text>
                <Button label="Share analysis video" onPress={() => Sharing.shareAsync(analysisMade.uri, { mimeType: 'video/mp4', dialogTitle: 'Rally analysis video' }).catch(() => {})} />
                <SaveToPhotos key={analysisMade.uri} uri={analysisMade.uri} />
              </>
            )}
            {analysisError && <Text style={[s.muted, { color: colors.red }]}>Could not make it: {analysisError}</Text>}
          </Card>
        );
      })()}

      {hasVideo && overlay && (
        <Card style={{ gap: 8 }}>
          <Label>Share with the overlay</Label>
          <Text style={s.muted}>
            Send the video and the overlay file to a computer. Put them in one folder and open the video in VLC or IINA to see the overlay,
            or burn it into a new video with tools/burn-overlay.sh.
          </Text>
          <View style={{ flexDirection: 'row', gap: 8 }}>
            <Button kind="ghost" label="Share video" style={{ flex: 1 }} onPress={() => shareVideoFile(match.videoUri!).catch(() => {})} />
            <View style={{ flex: 1 }}><SaveToPhotos uri={match.videoUri!} /></View>
            <Button
              kind="ghost"
              label="Share overlay"
              style={{ flex: 1 }}
              onPress={() => {
                const duration = match.durationMs ?? ((state.rallies[state.rallies.length - 1]?.endMs ?? 0) + 5000);
                const ass = buildAss({ config: state.config, rallies: state.rallies, overlay, durationMs: duration, hideEmptyShuttle: HIDE_EMPTY_SHUTTLE });
                shareOverlayFile(baseName(match.videoUri!), ass).catch(() => {});
              }}
            />
          </View>
        </Card>
      )}

      {!state.config.training && (
      <>
      <View style={s.row}>
        <Stat value={String(stats.count)} label="rallies" />
        <Stat value={stats.avgSeconds ? `${stats.avgSeconds.toFixed(1)}s` : '–'} label="avg time per point" />
        <Stat value={run ? String(run.length) : '–'} label="best run" />
      </View>

      {progression(state).map((p) => (
        <Card key={p.game}>
          <Label>Game {p.game} score</Label>
          <ScoreChart data={p} />
        </Card>
      ))}

      {overlay?.shots && overlay.shots.length > 0 && (
        <Card style={{ gap: 8 }}>
          <Label>Shots · {overlay.shots.length} named</Label>
          <Text style={s.muted}>The shot type comes from where the players stood, how long the shuttle took and how the racket hand was held at the hit (the stick figure). It is an estimate: a ? marks a guess. Tap a shot to jump the video to it.</Text>
          <ShotList
            shots={overlay.shots.slice(0, 60)}
            names={[...state.config.players.A, ...state.config.players.B]}
            colorOf={(p) => (p < state.config.players.A.length ? colors.near[p] : colors.far[p - state.config.players.A.length])}
            onSeek={hasVideo ? (ms) => { player.currentTime = ms / 1000; player.play(); } : undefined}
          />
          {overlay.shots.length > 60 && <Text style={s.muted}>Showing the first 60 of {overlay.shots.length}.</Text>}
        </Card>
      )}

      <Label>Every point · tap a time to jump there</Label>
      {EXPERIMENTS && state.rallies.some((r) => r.confirm) && (
        <Text style={s.muted}>Camera's suggestions: {describeAccuracy(suggestionAccuracy(state.rallies, match.autoUndone))}</Text>
      )}
      {state.rallies.map((r, i) => {
        const flagged = needsCheck(r);
        const asking = flagged && !!r.confirm; // "Confirm points" left it unanswered: offer the one-tap answers
        const why = r.confirm === 'disputed' ? ' · not confirmed, and the next serve suggests the other side won'
          : r.confirm === 'unconfirmed' || r.confirm === 'pending' ? ' · not confirmed'
          : flagged ? ' · check this one' : '';
        return (
          <Card key={i} style={[s.rally, flagged && { borderColor: colors.amber }]}>
            <Text style={s.num}>{i + 1}</Text>
            <Pressable style={{ flex: 1 }} onPress={() => jump(r.startMs)}>
              <Text style={s.who}>{sideLabel(state.config, r.winner)} won the point</Text>
              <Text style={s.muted}>
                {r.startMs != null ? formatClock(r.startMs) : '–'}
                {r.shots != null ? ` · ${r.shots} shots` : ''}
                {why}
              </Text>
            </Pressable>
            <Pressable onPress={() => toggleStar(i)} accessibilityRole="button" accessibilityLabel={r.starred ? 'Remove from the highlights' : 'Add to the highlights'} hitSlop={8}>
              <Text style={[s.fix, { marginRight: 10 }]}>{r.starred ? '★' : '☆'}</Text>
            </Pressable>
            {asking ? (
              <View style={{ alignItems: 'flex-end', gap: 6 }}>
                {r.confirm !== 'disputed' && <Pressable onPress={() => confirmRally(i)} accessibilityRole="button" accessibilityLabel="Confirm who won this point"><Text style={s.fix}>Confirm</Text></Pressable>}
                <Pressable onPress={() => flip(i)} accessibilityRole="button" accessibilityLabel="Swap who won this point"><Text style={s.fix}>Swap</Text></Pressable>
                {r.confirm === 'disputed' && <Pressable onPress={() => confirmRally(i)} accessibilityRole="button" accessibilityLabel="Keep who won this point"><Text style={[s.fix, { opacity: 0.7 }]}>Keep</Text></Pressable>}
              </View>
            ) : (
              <Pressable onPress={() => flip(i)} accessibilityRole="button" accessibilityLabel="Change who won this point"><Text style={s.fix}>Change</Text></Pressable>
            )}
          </Card>
        );
      })}
      </>
      )}
      {fileExists(analysisVideoUriFor(match.id)) && (
        <Card style={{ gap: 6 }}>
          <Label>Clean copy for analysis</Label>
          <Text style={s.muted}>
            {formatBytes(fileBytes(analysisVideoUriFor(match.id)))}. The same game with no score or tags drawn on it, at 960 pixels wide, for checking shuttle tracking on a computer.
          </Text>
          <Button kind="ghost" label="Share clean copy" onPress={() => Sharing.shareAsync(analysisVideoUriFor(match.id), { mimeType: 'video/mp4', dialogTitle: 'Clean copy for analysis' }).catch(() => {})} />
          <SaveToPhotos uri={analysisVideoUriFor(match.id)} />
          <Button kind="ghost" label="Delete clean copy" onPress={() => { removeFile(analysisVideoUriFor(match.id)); reload(); }} />
        </Card>
      )}
      <Card style={{ gap: 6 }}>
        <Label>Game data</Label>
        <Text style={s.muted}>
          The points, the players' positions and the named shots saved during this game, as one file (JSON). Send it with the clean copy to
          build the rally analysis video on a computer, or to analyse the game on the server.
          {overlay?.corners ? '' : ' The court was not set for this game, so the server cannot analyse it.'}
        </Text>
        <Button kind="ghost" label="Share game data (JSON)" onPress={() => shareGameData(match, overlay).catch(() => {})} />
      </Card>
      {fileExists(shuttleLogUriFor(match.id)) && (
        <Card style={{ gap: 6 }}>
          <Label>Shuttle tracker log</Label>
          <Text style={s.muted}>What the experimental shuttle tracker saw in this game, one line per frame. Send it to a computer to study how well it worked.</Text>
          <Button kind="ghost" label="Share log (CSV)" onPress={() => Sharing.shareAsync(shuttleLogUriFor(match.id), { mimeType: 'text/csv', dialogTitle: 'Shuttle tracker log' }).catch(() => {})} />
        </Card>
      )}
      {videoBytes > 0 && (
        <Card style={{ gap: 6 }}>
          <Label>Video file</Label>
          <Text style={s.muted}>{formatBytes(videoBytes)} on this phone.</Text>
          <Button kind="ghost" label="Delete video (keep score)" onPress={deleteVideo} />
        </Card>
      )}
      <Button kind="ghost" label="Delete game" onPress={remove} />
    </ScrollView>
  );
}

const s = StyleSheet.create({
  barBack: { height: 8, borderRadius: 4, backgroundColor: colors.line, overflow: 'hidden' },
  barFill: { height: 8, backgroundColor: colors.accent },
  toggle: { color: colors.accent, fontSize: 13, fontWeight: '600' },
  back: { color: colors.muted, fontSize: 16 },
  title: { color: colors.text, fontSize: 28, fontWeight: '700' },
  muted: { color: colors.muted, fontSize: 13 },
  video: { width: '100%', aspectRatio: 9 / 16, maxHeight: 420, borderRadius: 14, backgroundColor: '#000' },
  row: { flexDirection: 'row', gap: 8 },
  rally: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 10 },
  num: { color: colors.muted, fontSize: 18, fontWeight: '700', width: 28 },
  who: { color: colors.text, fontSize: 14, fontWeight: '600' },
  fix: { color: colors.accent, fontWeight: '600', fontSize: 13 },
});
