"""RallyCam's GPU worker on Modal (modal.com): one game in, results.json out.

Deploy once:   modal deploy modal_app.py
Try one game:  modal run modal_app.py --video game.mp4 --game game.json [--out results.json]

Before the first run (see README.md): build the analysis bundle (npm run build:worker, from the repository root) and upload the
TrackNetV3 checkpoints to the "rallycam-models" volume.
"""
import time
import uuid
from pathlib import Path

import modal

HERE = Path(__file__).resolve().parent
ANALYSIS_JS = HERE / "dist" / "server-analysis.js"
TRACKNET_COMMIT = "6eda442ada1740573f200f836d93edc9a541ee86"   # checked 2026-12, MIT licence
NODE_VERSION = "22.12.0"

image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("ffmpeg", "git", "curl", "xz-utils", "libgl1", "libglib2.0-0")
    .run_commands(f"curl -fsSL https://nodejs.org/dist/v{NODE_VERSION}/node-v{NODE_VERSION}-linux-x64.tar.xz | tar -xJ -C /usr/local --strip-components=1")
    # torch with CUDA 12 from PyPI; the rest is every package TrackNetV3's predict.py imports (read from its code)
    .pip_install("torch==2.5.1", "torchvision==0.20.1", "numpy<2.3", "opencv-python-headless", "pandas", "pillow", "tqdm", "parse",
                 "matplotlib", "pycocotools")
    .run_commands(f"git clone https://github.com/qaz812345/TrackNetV3 /opt/TrackNetV3 && cd /opt/TrackNetV3 && git checkout {TRACKNET_COMMIT}")
    # bake the people-and-pose model's weights into the image, so a run does not download them
    .run_commands("python -c \"from torchvision.models.detection import keypointrcnn_resnet50_fpn as k, KeypointRCNN_ResNet50_FPN_Weights as W; k(weights=W.COCO_V1)\"")
    .add_local_python_source("pipeline")
    .add_local_file(ANALYSIS_JS, "/app/server-analysis.js")
)

app = modal.App("rallycam-worker", image=image)
models = modal.Volume.from_name("rallycam-models", create_if_missing=True)
jobs = modal.Volume.from_name("rallycam-jobs", create_if_missing=True)


@app.function(gpu="L4", cpu=4, memory=16384, timeout=3600, volumes={"/models": models, "/jobs": jobs})
def analyse(job_id: str, player_fps: float = 15.0) -> dict:
    """Analyses /jobs/<job_id>/video.mp4 with /jobs/<job_id>/game.json and writes /jobs/<job_id>/out/. Returns results.json's timings."""
    import json

    from pipeline.run import run

    jobs.reload()
    job = Path("/jobs") / job_id
    t = time.time()
    results = run(job / "video.mp4", job / "game.json", job / "out", Path("/opt/TrackNetV3"), Path("/models/tracknet"),
                  Path("/app/server-analysis.js"), "cuda", player_fps)
    jobs.commit()
    r = json.loads(results.read_text())
    return {"job_id": job_id, "wall_s": round(time.time() - t, 1), "timings": r["timings"], "points": len(r["rallies"]),
            "shots": len(r["overlay"].get("shots") or []), "flights": len(r["scene"]["segments"])}


@app.local_entrypoint()
def main(video: str, game: str, out: str = "results.json", player_fps: float = 15.0):
    """Uploads one game, analyses it on a GPU and downloads results.json. Prints the time each step took."""
    if not ANALYSIS_JS.exists():
        raise SystemExit(f"{ANALYSIS_JS} is missing: run `npm run build:worker` in the repository root first")
    job_id = time.strftime("%Y%m%d-%H%M%S-") + uuid.uuid4().hex[:6]
    with jobs.batch_upload() as batch:
        batch.put_file(video, f"/{job_id}/video.mp4")
        batch.put_file(game, f"/{job_id}/game.json")
    print(f"Uploaded as job {job_id}; analysing on an L4...")
    summary = analyse.remote(job_id, player_fps)
    with open(out, "wb") as f:
        for chunk in jobs.read_file(f"/{job_id}/out/results.json"):
            f.write(chunk)
    print(summary)
    tm = summary["timings"]
    gpu_s = tm.get("shuttle_s", 0) + tm.get("players_s", 0)
    print(f"Wrote {out}. GPU steps {gpu_s:.0f} s, whole run {summary['wall_s']:.0f} s "
          f"(about ${summary['wall_s'] * 0.000206:.3f} of L4 time at $0.000206/s, plus CPU and memory).")
