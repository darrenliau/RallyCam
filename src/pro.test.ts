import { describe, expect, it } from 'vitest';
import { canUse, entitlement, PRO_FEATURES, showMark } from './proModel';

describe('Free and Pro', () => {
  it('nobody has Pro until purchases exist, except a test build previewing it', () => {
    expect(entitlement({ experiments: true, previewPro: false })).toEqual({ pro: false, preview: false });
    expect(entitlement({ experiments: false, previewPro: true })).toEqual({ pro: false, preview: false }); // a store build ignores the preview
    expect(entitlement({ experiments: true, previewPro: true })).toEqual({ pro: true, preview: true });
    expect(entitlement({ experiments: false, previewPro: false, purchased: true })).toEqual({ pro: true, preview: false });
  });

  it('gates every Pro feature, and the mark is shown on Free only', () => {
    const free = entitlement({ experiments: false, previewPro: false });
    const pro = entitlement({ experiments: false, previewPro: false, purchased: true });
    for (const f of Object.keys(PRO_FEATURES) as (keyof typeof PRO_FEATURES)[]) {
      expect(canUse(f, free)).toBe(false);
      expect(canUse(f, pro)).toBe(true);
    }
    expect(showMark(free)).toBe(true);
    expect(showMark(pro)).toBe(false);
  });
});
