import { router } from 'expo-router';
import { useState } from 'react';
import { FlatList, Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Button } from '../components/ui';
import { colors } from '../theme';
import notices from '../licences/notices.json';

/** Settings › Acknowledgements: the software and models in RallyCam and their licences (tools/third-party-notices.ts). */
export default function Licences() {
  const insets = useSafeAreaInsets();
  const [open, setOpen] = useState<number | null>(null);
  return (
    <FlatList
      data={notices.items}
      keyExtractor={(it, i) => `${it.n}@${it.v}#${i}`}
      contentContainerStyle={{ paddingTop: insets.top + 12, paddingHorizontal: 16, paddingBottom: insets.bottom + 24, gap: 6 }}
      ListHeaderComponent={
        <View style={{ gap: 6, marginBottom: 6 }}>
          <Text style={s.title}>Acknowledgements</Text>
          <Text style={s.muted}>RallyCam is built with this open-source software and these models. Tap one to read its licence.</Text>
        </View>
      }
      renderItem={({ item, index }) => (
        <Pressable onPress={() => setOpen(open === index ? null : index)} accessibilityRole="button" style={s.row}>
          <Text style={s.name}>{item.n} <Text style={s.muted}>{item.v}</Text></Text>
          <Text style={s.muted}>{item.l}</Text>
          {open === index && <Text style={s.text}>{notices.texts[item.t] || 'No licence text was published with this package.'}</Text>}
        </Pressable>
      )}
      ListFooterComponent={<Button kind="ghost" label="Back" onPress={() => router.back()} style={{ marginTop: 10 }} />}
    />
  );
}

const s = StyleSheet.create({
  title: { color: colors.text, fontSize: 28, fontWeight: '700' },
  row: { paddingVertical: 8, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.muted, gap: 2 },
  name: { color: colors.text, fontSize: 15, fontWeight: '600' },
  muted: { color: colors.muted, fontSize: 12 },
  text: { color: colors.text, fontSize: 11, marginTop: 6, fontFamily: 'Menlo' },
});
