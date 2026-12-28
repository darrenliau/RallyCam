import { router } from 'expo-router';
import { StyleSheet, Text, View } from 'react-native';
import { PRO_FEATURES, type ProFeature } from '../pro';
import { colors } from '../theme';
import { Button, Card, Label } from './ui';

/** Stands in for a Pro feature on Free: what it does, and a way to read about Pro. */
export function ProTeaser({ feature }: { feature: ProFeature }) {
  const f = PRO_FEATURES[feature];
  return (
    <Card style={{ gap: 8 }}>
      <View style={s.row}>
        <Label>{f.title}</Label>
        <Text style={s.badge}>PRO</Text>
      </View>
      <Text style={s.muted}>{f.detail}</Text>
      <Button kind="ghost" label="About Pro" onPress={() => router.push('/pro')} />
    </Card>
  );
}

const s = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  badge: { color: colors.bg, backgroundColor: colors.amber, fontSize: 11, fontWeight: '800', paddingHorizontal: 6, paddingVertical: 2, borderRadius: 4, overflow: 'hidden' },
  muted: { color: colors.muted, fontSize: 13 },
});
