import { useState } from 'react';
import { Text } from 'react-native';
import { saveVideoToPhotos } from '../export/savePhotos';
import { colors } from '../theme';
import { Button } from './ui';

/** "Save to Photos" for one video, with what happened under it. */
export function SaveToPhotos({ uri, kind = 'ghost', style }: { uri: string; kind?: 'primary' | 'ghost'; style?: object }) {
  const [state, setState] = useState<'idle' | 'saving' | 'saved' | { error: string }>('idle');
  const save = async () => {
    if (state === 'saving') return;
    setState('saving');
    const r = await saveVideoToPhotos(uri);
    setState(r.ok ? 'saved' : { error: r.message });
  };
  return (
    <>
      <Button kind={kind} label={state === 'saving' ? 'Saving…' : state === 'saved' ? 'Saved to Photos ✓' : 'Save to Photos'} onPress={save} disabled={state === 'saving' || state === 'saved'} style={style} />
      {typeof state === 'object' && <Text style={{ color: colors.red, fontSize: 13 }}>{state.error}</Text>}
    </>
  );
}
