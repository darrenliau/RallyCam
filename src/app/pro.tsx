import { router } from 'expo-router';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Button, Card, Label } from '../components/ui';
import { PRO_FEATURES, PRO_PRICES, usePro, type ProFeature } from '../pro';
import { colors } from '../theme';

const FREE = ['Record games, with the score drawn into the video', 'Scoring with the buttons, the Apple Watch, or automatic scoring with Confirm points', 'Share the video (with a small RallyCam mark)', 'Stats for your last few games'];

/**
 * What Pro adds and what it will cost. Purchases are not switched on yet (docs/free-pro.md): the buttons say so, and nothing is
 * bought or signed up for here.
 */
export default function About() {
  const insets = useSafeAreaInsets();
  const pro = usePro();
  return (
    <ScrollView contentContainerStyle={{ paddingTop: insets.top + 12, paddingHorizontal: 16, paddingBottom: insets.bottom + 24, gap: 10 }}>
      <Text style={s.title}>RallyCam Pro</Text>
      {pro.preview && <Text style={[s.muted, { color: colors.amber }]}>This test build is previewing Pro (Settings › Test build).</Text>}

      <Card style={{ gap: 6 }}>
        <Label>Free</Label>
        {FREE.map((f) => <Text key={f} style={s.item}>• {f}</Text>)}
      </Card>

      <Card style={{ gap: 8 }}>
        <View style={s.row}>
          <Label>Pro</Label>
          <Text style={s.badge}>PRO</Text>
        </View>
        {(Object.keys(PRO_FEATURES) as ProFeature[]).map((k) => (
          <View key={k} style={{ gap: 2 }}>
            <Text style={s.itemTitle}>{PRO_FEATURES[k].title}</Text>
            <Text style={s.muted}>{PRO_FEATURES[k].detail}</Text>
          </View>
        ))}
      </Card>

      <Card style={{ gap: 8 }}>
        <Button label={PRO_PRICES.yearly} onPress={() => {}} disabled />
        <Button kind="ghost" label={PRO_PRICES.monthly} onPress={() => {}} disabled />
        <Text style={s.muted}>Pro is not on sale yet. When it is, it will be bought through the App Store and can be cancelled there at any time.</Text>
      </Card>

      <Button kind="ghost" label="Back" onPress={() => router.back()} />
    </ScrollView>
  );
}

const s = StyleSheet.create({
  title: { color: colors.text, fontSize: 32, fontWeight: '700' },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  badge: { color: colors.bg, backgroundColor: colors.amber, fontSize: 11, fontWeight: '800', paddingHorizontal: 6, paddingVertical: 2, borderRadius: 4, overflow: 'hidden' },
  item: { color: colors.text, fontSize: 14 },
  itemTitle: { color: colors.text, fontSize: 15, fontWeight: '600' },
  muted: { color: colors.muted, fontSize: 13 },
});
