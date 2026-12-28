# Licences

Status as of the licences pull request. This is a working summary, not legal advice; have a lawyer look at the open items before a
paid launch.

## RallyCam's own code
- **Proprietary, all rights reserved** (`LICENSE`, `modules/rallycam-export/LICENSE`, `"license": "UNLICENSED"` in package.json).
  The old files were Expo's MIT template text, which granted everyone the right to copy and resell the code.
- Copyright holder: **Darren Liau** (from the repository owner). If the app is sold through a company, change the name in both
  LICENSE files and on the App Store listing to the company's.

## Third-party software in the app
- `THIRD_PARTY_NOTICES.md` and Settings > Acknowledgements list every production package (233 components) with its licence text.
  Regenerate them with `npx tsx tools/third-party-notices.ts` after changing packages; a test fails if they are out of date.
- **Licences:** MIT, ISC, BSD, Apache-2.0 and similar permissive ones. **No GPL, LGPL, AGPL or MPL.** These all allow a closed,
  paid app if their notices ship with it, which the Acknowledgements screen does.
- **Without a licence file:** 24 entries (MIT or ISC packages, some in two versions) ship none. Their notices use the standard text with the authors from their
  package.json.
- **`@sentry/cli`:** under the Functional Source License (FSL-1.1, which turns into MIT after two years). It is a build tool for
  uploading debug symbols, not part of the app, and is used as Sentry intends.

## Models

| | Code | Weights | Training data | Commercial use |
|---|---|---|---|---|
| **TrackNetV3** (shuttle, in the app as Core ML) | MIT, © 2024 qaz812345 | MIT: the README says the licence covers "both the codebase and the pretrained model checkpoints … for both non-commercial and commercial purposes" | Shuttlecock Trajectory Dataset (TUIK lab, NYCU): **terms not found** | Code and weights: yes, with the MIT notice (in Acknowledgements). Data: **open** |
| **SSD MobileNet v2 COCO** (person detector, older camera path) | Apache-2.0 (TensorFlow Object Detection API, via google-coral/test_data) | Apache-2.0 | COCO: annotations CC BY 4.0, images from Flickr under their own licences | Generally treated as fine for commercial use; notice in Acknowledgements |
| **Keypoint R-CNN** (server worker only, not shipped yet) | BSD-3 (torchvision) | BSD-3 (torchvision) | COCO keypoints | As above; check before cloud analysis launches |

### What could block commercial use
1. **TrackNetV3's training data.** The dataset's terms are on a hackmd.io page
   (https://hackmd.io/@TUIK/rJkRW54cU) that could not be read from here. The CoachAI GitHub projects are MIT, but this dataset is
   not in them. If its terms say "research only" or "non-commercial", a model trained on it could be challenged even though the
   weights' own licence is MIT. The dataset is labelled broadcast footage of professional matches, which adds a second question
   (the broadcasters' rights in the frames). **Action:** read the page's terms, and if unclear, email the dataset's authors to ask
   whether commercial use of models trained on it is allowed. A clean alternative is to fine-tune or retrain on RallyCam's own
   recordings (`tools/train/`, needs a GPU and labelled clips).
2. **COCO-trained detectors.** Very widely used commercially; the images' Flickr licences are the usual caveat. Low risk.
3. **Trademarks.** "TrackNet" is a research name, not used in the app's UI. Avoid naming BWF or other events in marketing.

## Kept notices
- MIT notice of TrackNetV3: `src/licences/TrackNetV3.LICENSE.txt` and Acknowledgements.
- Apache-2.0 notice of the person detector: Acknowledgements.
- Expo's MIT notice: with the Expo packages in Acknowledgements; also mentioned in `modules/rallycam-export/LICENSE`, which started
  from Expo's module template.
