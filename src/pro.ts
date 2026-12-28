import { EXPERIMENTS } from './config';
import { entitlement, type Entitlement } from './proModel';
import { useSettings } from './settings';

/** Free and Pro: the rules are in proModel.ts (pure, tested); this adds the hook that reads the test-build preview setting. */
export * from './proModel';

export function usePro(): Entitlement {
  const settings = useSettings();
  return entitlement({ experiments: EXPERIMENTS, previewPro: settings.previewPro });
}
