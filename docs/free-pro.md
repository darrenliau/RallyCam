# Free and Pro (proposal)

Status: **design only**. The gates are in the app (`src/pro.ts`, `src/proModel.ts`); nobody has Pro, and there are no purchases or
accounts. Test builds can preview Pro (Settings > Test build > Preview Pro). Turning purchases on needs your approval.

## The split

| | Free | Pro |
|---|---|---|
| Record games (all video qualities, lenses, Apple Watch) | ✓ | ✓ |
| Scoring: buttons, watch, automatic scoring with Confirm points | ✓ | ✓ |
| Video with the score drawn in, shared | ✓ with a small RallyCam mark | ✓ no mark |
| Rally-only and highlight videos | – | ✓ |
| Rally analysis video (3D flights, height, speed, sound) | – | ✓ |
| Stats | last 5 games | all games, trends |
| Shot names, smash speed, cloud analysis | later | later |

Free has to be genuinely useful on its own: recording and scoring a whole game, and sharing it, are never limited. Pro is what
saves time after the game (no scrubbing through breaks) and what looks good to share (no mark, the analysis video).

## Prices
- **Monthly:** US$7.99.
- **Yearly:** US$49.99 (about 48% less than 12 months).
- Suggested: a 7-day free trial on the yearly plan, and family sharing on.
- Local prices come from the App Store price tiers.

## In the app
- `proModel.ts`: `entitlement()` (the one answer to "has Pro?"), `canUse(feature)`, `showMark()`, the feature list and prices,
  `FREE_STATS_GAMES`. Tested in `src/pro.test.ts`.
- **Gates:**
  - **The mark:** drawn into the video while recording, in the exported overlay video, and in rally and highlight videos.
  - **Review:** the rally videos and analysis video cards show a "PRO" card on Free.
  - **Stats:** Free shows the last 5 games, plus a Pro card when there are more.
- **About Pro** (`src/app/pro.tsx`): what Free and Pro include and the planned prices. The buy buttons are switched off, with "not
  on sale yet".

## Turning purchases on (not done; needs approval)
1. Create the subscription group and the two auto-renewing products in App Store Connect, with the paid apps agreement and tax and
   banking details.
2. Choose how to buy. The options:
   - **StoreKit 2 directly**, through a small native module: no third party and no account, but you handle receipts and renewals.
   - **RevenueCat** (`react-native-purchases`): quicker, with a dashboard, but it needs a RevenueCat account and adds a third party
     to the privacy policy.
3. Wire the result into `entitlement({ purchased })`. Add "Restore purchases" and the subscription terms links Apple requires on
   the About Pro screen.
4. Update the privacy policy's Purchases section and the App Store privacy answers.
