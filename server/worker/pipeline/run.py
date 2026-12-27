"""One game, start to finish: video + game.json in, results.json out. Runs the same on a Modal GPU (modal_app.py) or any machine with
the models installed. Each step's time goes into results.json (timings), which is what the cost per game is worked out from.

  python -m pipeline.run --video game.mp4 --game game.json --out out/ [--tracknet-repo /opt/TrackNetV3 --ckpts /models/tracknet]
      [--analysis-js dist/server-analysis.js] [--device cuda] [--player-fps 15] [--shuttle-csv given.csv] [--players-jsonl given.jsonl]
"""
import argparse
import json
import subprocess
import time
from pathlib import Path

from . import media


def run(video: Path, game: Path, out: Path, tracknet_repo: Path, ckpts: Path, analysis_js: Path, device: str = "cuda",
        player_fps: float = 15.0, shuttle_csv: Path | None = None, players_jsonl: Path | None = None) -> Path:
    out.mkdir(parents=True, exist_ok=True)
    timings: dict[str, float] = {}

    def timed(name, fn):
        t = time.time()
        r = fn()
        timings[f"{name}_s"] = round(time.time() - t, 2)
        print(f"{name}: {timings[f'{name}_s']} s", flush=True)
        return r

    meta = timed("probe", lambda: media.probe(video))
    (out / "video.json").write_text(json.dumps({k: meta[k] for k in ("width", "height", "fps", "duration")}))
    audio = out / "audio.f32"
    has_audio = timed("audio", lambda: meta["has_audio"] and media.extract_audio(video, audio))

    if shuttle_csv is None:
        from .shuttle import run_tracknet
        shuttle_csv = timed("shuttle", lambda: run_tracknet(video, out / "shuttle.csv", tracknet_repo, ckpts))
    if players_jsonl is None:
        from .players import detect_players
        players_jsonl = out / "players.jsonl"
        n = timed("players", lambda: detect_players(video, players_jsonl, meta["fps"], meta["frames"], player_fps, device))
        timings["player_frames"] = n

    (out / "timings.json").write_text(json.dumps(timings))
    results = out / "results.json"
    cmd = ["node", str(analysis_js), "--game", str(game), "--video-meta", str(out / "video.json"), "--shuttle", str(shuttle_csv),
           "--players", str(players_jsonl), "--timings", str(out / "timings.json"), "--out", str(results)]
    if has_audio:
        cmd += ["--audio", str(audio), "--audio-rate", "16000"]
    timed("analysis", lambda: subprocess.run(cmd, check=True))
    # the analysis step's own time, added after it finished
    r = json.loads(results.read_text())
    r["timings"]["analysis_s"] = timings["analysis_s"]
    r["timings"]["total_s"] = round(sum(v for k, v in timings.items() if k.endswith("_s")), 2)
    results.write_text(json.dumps(r))
    return results


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--video", required=True, type=Path)
    ap.add_argument("--game", required=True, type=Path)
    ap.add_argument("--out", required=True, type=Path)
    ap.add_argument("--tracknet-repo", type=Path, default=Path("/opt/TrackNetV3"))
    ap.add_argument("--ckpts", type=Path, default=Path("/models/tracknet"))
    ap.add_argument("--analysis-js", type=Path, default=Path(__file__).resolve().parents[1] / "dist" / "server-analysis.js")
    ap.add_argument("--device", default="cuda")
    ap.add_argument("--player-fps", type=float, default=15.0)
    ap.add_argument("--shuttle-csv", type=Path, help="use this TrackNetV3 CSV instead of running the model")
    ap.add_argument("--players-jsonl", type=Path, help="use these people instead of running the model")
    a = ap.parse_args()
    print(run(a.video, a.game, a.out, a.tracknet_repo, a.ckpts, a.analysis_js, a.device, a.player_fps, a.shuttle_csv, a.players_jsonl))


if __name__ == "__main__":
    main()
