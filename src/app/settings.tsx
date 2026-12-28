import { EXPERIMENTS } from '../config';
import { router, useFocusEffect } from 'expo-router';
import { useCallback, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Switch, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { usesNativeCapture } from '../camera/RecorderView';
import { Capture } from '../../modules/rallycam-export/src/capture';
import { Card, Label } from '../components/ui';
import { ANALYSIS_MB_PER_MINUTE, formatBytes, freeSpaceBytes, videosFolderStats } from '../export/storage';
import { FRAMING_MODES, type FramingMode } from '../settingsModel';
import { effectiveFraming, framingAvailability } from '../framingSupport';
import { QUALITY, mbPerMinute, updateSettings, useSettings, type VideoQuality } from '../settings';
import { colors, radius } from '../theme';

type WatchStatus = { supported: boolean; paired?: boolean; installed?: boolean; reachable?: boolean };

/** What to tell the user about the link to their Apple Watch. */
function watchLine(w: WatchStatus | null): string {
  if (!w) return 'Looking for a watch…';
  if (!w.supported) return 'This phone cannot link to a watch.';
  if (!w.paired) return 'No Apple Watch is paired with this phone.';
  if (!w.installed) return 'The RallyCam watch app is not installed yet. Open the Watch app on the phone and install RallyCam.';
  if (w.reachable) return 'Connected: the watch app is open.';
  return 'Ready. Open RallyCam on the watch to see the camera.';
}

export default function Settings() {
  const insets = useSafeAreaInsets();
  const settings = useSettings();
  const [storage, setStorage] = useState({ free: 0, used: 0, count: 0 });
  useFocusEffect(useCallback(() => {
    const v = videosFolderStats();
    setStorage({ free: freeSpaceBytes(), used: v.bytes, count: v.count });
  }, []));
  // Is the watch paired, does it have the app, can it be reached: looked at again every couple of seconds while this screen is open
  const [watch, setWatch] = useState<WatchStatus | null>(null);
  useFocusEffect(useCallback(() => {
    const native = Capture;
    if (!native) return;
    const read = () => setWatch(native.getWatchStatus());
    read();
    const id = setInterval(read, 2000);
    return () => clearInterval(id);
  }, []));

  return (
    <ScrollView contentContainerStyle={{ paddingTop: insets.top + 12, paddingHorizontal: 16, paddingBottom: insets.bottom + 24, gap: 12 }}>
      <Pressable onPress={() => router.back()} accessibilityRole="button"><Text style={s.back}>‹ Back</Text></Pressable>
      <Text style={s.title}>Settings</Text>

      <Card style={{ gap: 8 }}>
        <Label>Video quality</Label>
        {(Object.keys(QUALITY) as VideoQuality[]).map((q) => {
          const p = QUALITY[q];
          const on = settings.quality === q;
          return (
            <Pressable key={q} accessibilityRole="radio" accessibilityState={{ selected: on }} onPress={() => updateSettings({ quality: q })} style={[s.option, on && s.optionOn]}>
              <View style={{ flex: 1 }}>
                <Text style={[s.optionTitle, on && { color: colors.bg }]}>{p.label}</Text>
                <Text style={[s.muted, on && { color: colors.bg }]}>{p.note}</Text>
              </View>
              <Text style={[s.optionSize, on && { color: colors.bg }]}>~{Math.round(mbPerMinute(p))} MB/min</Text>
            </Pressable>
          );
        })}
        {!usesNativeCapture && <Text style={s.muted}>This applies to the iPhone camera in the full app. Expo Go and Android use their own camera settings.</Text>}
      </Card>

      <Card style={{ gap: 6 }}>
        <Label>Storage</Label>
        <Text style={s.value}>{formatBytes(storage.used)} <Text style={s.muted}>used by {storage.count} video{storage.count === 1 ? '' : 's'}</Text></Text>
        <Text style={s.value}>{Number.isFinite(storage.free) ? formatBytes(storage.free) : '–'} <Text style={s.muted}>free on this phone</Text></Text>
        <Text style={s.muted}>To free space, open a game and tap "Delete video". The score and stats are kept.</Text>
        {usesNativeCapture && (
          <View style={[s.row, { marginTop: 6 }]}>
            <View style={{ flex: 1 }}>
              <Label>Keep a clean copy</Label>
              <Text style={s.muted}>
                Also saves each game with no score or tags drawn on it, 960 pixels wide, about {Math.round(ANALYSIS_MB_PER_MINUTE)} MB a minute on top of the normal video. The rally analysis video and shuttle tracking afterwards are made from it.
              </Text>
            </View>
            <Switch value={settings.keepAnalysisCopy} onValueChange={(v) => updateSettings({ keepAnalysisCopy: v })} accessibilityLabel="Keep a clean copy" />
          </View>
        )}
      </Card>

      {usesNativeCapture && (
        <Card style={{ gap: 6 }}>
          <View style={s.row}>
            <View style={{ flex: 1 }}>
              <Label>Apple Watch</Label>
              <Text style={s.muted}>Shows a small live picture of the camera on your watch while you record, and has buttons to add, undo or swap a point. Open RallyCam on the watch to use it.</Text>
            </View>
            <Switch value={settings.watchPreview} onValueChange={(v) => updateSettings({ watchPreview: v })} accessibilityLabel="Watch preview" />
          </View>
          <Text style={s.muted}>{watchLine(watch)}</Text>
        </Card>
      )}

      {usesNativeCapture && (
        <Card style={{ gap: 6 }}>
          <View style={s.row}>
            <View style={{ flex: 1 }}>
              <Label>Automatic scoring</Label>
              <Text style={s.muted}>Follows the shuttle with the camera to give points by itself and draws its path. It is still being tuned, so check the points (see Confirm points below), or leave it off and score with the buttons or the watch.</Text>
            </View>
            <Switch value={settings.experimentalShuttle} onValueChange={(v) => updateSettings({ experimentalShuttle: v })} accessibilityLabel="Automatic scoring" />
          </View>
          {settings.experimentalShuttle && (
            <View style={s.row}>
              <View style={{ flex: 1 }}>
                <Label>Confirm points</Label>
                <Text style={s.muted}>
                  When the camera ends a rally, it suggests who won on the phone and the Apple Watch. One tap confirms it, one tap swaps it. The point is on the score either way; ones nobody checked before the next serve are marked in Review.
                </Text>
              </View>
              <Switch value={settings.confirmPoints} onValueChange={(v) => updateSettings({ confirmPoints: v })} accessibilityLabel="Confirm points" />
            </View>
          )}
          {EXPERIMENTS && (
            <View style={{ gap: 6 }}>
              <Label>Auto-framing · experimental</Label>
              <Text style={s.muted}>
                Start with a closer view (about the 1x lens) and widen gradually, in the preview and the saved video, when a player or the shuttle nears the edge. Crop: a moving window cut from a 4K picture. Lens: the real lens zooms. Needs Automatic scoring above and a phone and build that can do it; a mode that cannot is greyed out with the reason.
              </Text>
              {FRAMING_MODES.map((m: FramingMode) => {
                const avail = framingAvailability(Capture)[m];
                const on = effectiveFraming(settings.framing, framingAvailability(Capture)) === m;
                return (
                  <Pressable key={m} accessibilityRole="radio" accessibilityState={{ selected: on, disabled: !avail.ok }} disabled={!avail.ok} onPress={() => updateSettings({ framing: m })} style={[s.option, on && s.optionOn, !avail.ok && { opacity: 0.45 }]}>
                    <View style={{ flex: 1 }}>
                      <Text style={[s.optionTitle, on && { color: colors.bg }]}>{m === 'off' ? 'Off' : m === 'crop' ? 'Crop (4K window)' : 'Lens zoom'}</Text>
                      {!avail.ok && <Text style={s.muted}>Not available: {avail.reason}</Text>}
                      {avail.ok && avail.note && <Text style={[s.muted, { color: colors.amber }]}>{avail.note}</Text>}
                    </View>
                  </Pressable>
                );
              })}
            </View>
          )}
          {EXPERIMENTS && (
            <View style={s.row}>
              <View style={{ flex: 1 }}>
                <Label>Shot types · experimental</Label>
                <Text style={s.muted}>
                  Names each shot (serve, clear, drop, smash, net shot, drive) and draws a stick figure of how it was hit, using the body pose of the players nearest the shuttle. Needs Automatic scoring above to be on and the players to be tracked. A hot phone slows it down or stops it.
                </Text>
              </View>
              <Switch value={settings.shotTypes} onValueChange={(v) => updateSettings({ shotTypes: v })} accessibilityLabel="Shot types" />
            </View>
          )}
        </Card>
      )}

      <Card style={{ gap: 6 }}>
        <View style={s.row}>
          <View style={{ flex: 1 }}>
            <Label>Send crash reports</Label>
            <Text style={s.muted}>If RallyCam crashes, it sends what failed and where in the app, with the phone model and iOS version. Never video, pictures or names. Your games and videos stay on this phone.</Text>
          </View>
          <Switch value={settings.crashReports} onValueChange={(v) => updateSettings({ crashReports: v })} accessibilityLabel="Send crash reports" />
        </View>
      </Card>

      <Pressable onPress={() => router.push('/pro')} accessibilityRole="button">
        <Card><Text style={s.link}>RallyCam Pro ›</Text></Card>
      </Pressable>

      {EXPERIMENTS && (
        <Card style={{ gap: 6 }}>
          <Label>Test build</Label>
          <Text style={s.muted}>Experimental features are on in this build: the debug panel and "Simulate players" on the Record screen, shuttle speed and shot cards, and the shuttle log on the Review screen. Please send feedback from TestFlight.</Text>
          <View style={s.row}>
            <View style={{ flex: 1 }}>
              <Label>Preview Pro</Label>
              <Text style={s.muted}>Act as if Pro were bought, to try the Pro features. Nothing is bought.</Text>
            </View>
            <Switch value={settings.previewPro} onValueChange={(v) => updateSettings({ previewPro: v })} accessibilityLabel="Preview Pro" />
          </View>
        </Card>
      )}


      <Pressable onPress={() => router.push('/guide')} accessibilityRole="button">
        <Card><Text style={s.link}>How RallyCam works ›</Text></Card>
      </Pressable>
      <Pressable onPress={() => router.push('/licences')} accessibilityRole="button">
        <Card><Text style={s.link}>Acknowledgements ›</Text></Card>
      </Pressable>
    </ScrollView>
  );
}

const s = StyleSheet.create({
  back: { color: colors.muted, fontSize: 16 },
  title: { color: colors.text, fontSize: 32, fontWeight: '700' },
  muted: { color: colors.muted, fontSize: 13 },
  value: { color: colors.text, fontSize: 18, fontWeight: '600' },
  option: { flexDirection: 'row', alignItems: 'center', gap: 10, borderWidth: 1, borderColor: colors.line, borderRadius: radius.md, padding: 12 },
  optionOn: { backgroundColor: '#fff', borderColor: '#fff' },
  optionTitle: { color: colors.text, fontSize: 16, fontWeight: '600' },
  optionSize: { color: colors.muted, fontSize: 13, fontWeight: '600' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  link: { color: colors.accent, fontSize: 16, fontWeight: '600' },
});
