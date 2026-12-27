# RallyCam GPU worker (Modal)

Analyses a recorded game after it is played: the shuttle, the players and their body pose, then the app's own game logic. In: the
recording's clean copy and `game.json`. Out: `results.json` (points, shots, overlay, 3D scene, and the time each step took).

```
video.mp4 ─┬─ ffprobe, sound (16 kHz mono)                         media.py
           ├─ shuttle: TrackNetV3 + InpaintNet (GPU)                shuttle.py
           └─ people + 13 joints: Keypoint R-CNN, 15 a second (GPU)  players.py
game.json ─┴─ node dist/server-analysis.js                          tools/server-analysis.ts
                ├─ src/serverAnalysis/replay.ts: the Record screen's logic (player tracker, shuttle filter and estimator,
                │   hitter and pose of each hit, rally end, who won, next-serve check), played over the models' output
                └─ src/rallyExport/scene.ts: camera, 3D flights, sound hits (phase A)
           ─► results.json  (src/serverAnalysis/results.ts AnalysisResults)
```

## One-time setup
1. A Modal account, then on your computer: `pip install modal` and `modal setup` (it opens a browser to sign in).
2. The TrackNetV3 checkpoints. They are on Google Drive and cannot be fetched by a script: download the checkpoints zip linked from
   the TrackNetV3 README (https://github.com/qaz812345/TrackNetV3), unzip it, and upload both files:
   ```
   modal volume create rallycam-models
   modal volume put rallycam-models TrackNet_best.pt /tracknet/TrackNet_best.pt
   modal volume put rallycam-models InpaintNet_best.pt /tracknet/InpaintNet_best.pt
   ```
   (MIT licence per the repository. The Keypoint R-CNN weights are torchvision's, BSD licence, and are baked into the image.)
3. Build the analysis bundle, from the repository root: `npm run build:worker` (writes `server/worker/dist/server-analysis.js`;
   build it again after changing anything under `src/`).

## Try one game
From `server/worker/`:
```
modal run modal_app.py --video game.mp4 --game game.json --out results.json
```
The first run builds the image (several minutes, once). It prints the time of each step and an estimate of the GPU cost.
`--player-fps 8` halves the people step if it turns out to be the slow one.

`game.json` (src/serverAnalysis/results.ts GameUpload):
```json
{ "version": 1, "session": "G-2026-12-27-1",
  "config": { "type": "doubles", "players": { "A": ["Ann", "Bo"], "B": ["Cy", "Di"] }, "bestOf": 1, "firstServer": "A" },
  "corners": { "farLeft": {"x":0.41,"y":0.59}, "farRight": {"x":0.55,"y":0.59}, "nearRight": {"x":0.87,"y":0.86}, "nearLeft": {"x":-0.12,"y":0.86} } }
```
Corners are fractions of the uploaded video's frame (as the app saves them). Side A is the near side.

## Without a GPU
`python -m pipeline.run --video v.mp4 --game game.json --out out/ --device cpu` runs the same steps (slowly) on any machine with
`requirements.txt`, ffmpeg and Node 22. `--shuttle-csv` and `--players-jsonl` skip a model and use its saved output instead.

## Tests
- `python -m unittest discover -s tests` (numpy only): joint order, keypoint confidence, shirt colour, frame sampling.
- `npx vitest run src/serverAnalysis` (repository root): the replay on a synthetic rally (point, hitters, shot names, overlay).

## Checked so far, and not
- Checked here: the Node half and `run.py` end to end on synthetic model output (a rally: 1 point to the right side, both hitters
  named, 3 flights fitted with apexes within 1 cm), and the Python helpers.
- **Not run yet: the models and Modal itself.** This environment has no GPU, no Modal account and not the TrackNetV3 checkpoints.
  The first `modal run` on a real recording is the test of `shuttle.py`, `players.py` and the image.
- Untuned: the keypoint confidence mapping (convert.py), and the tracker's settings at 15 looks a second.
- The clean copy has the recording's sound from builds after phase C (CaptureController writes the microphone's samples to both files). Clean copies recorded before that are picture only: no hit sounds for them.

## Next
Storage (Cloudflare R2) with signed upload URLs, the job API and accounts (Supabase), a push when results are ready, and the app's
upload and import. The worker then reads the video from R2 instead of the jobs volume.
