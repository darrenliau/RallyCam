"""The shuttle: TrackNetV3 (MIT licence, github.com/qaz812345/TrackNetV3) with its InpaintNet gap filler, run through the authors' own
predict.py. --large_video makes it read the video as it goes instead of loading every frame (which needs tens of GB for a whole game)."""
import shutil
import subprocess
import sys
from pathlib import Path


def run_tracknet(video: Path, out_csv: Path, repo: Path, ckpts: Path, batch_size: int = 16, inpaint: bool = True) -> Path:
    """Writes TrackNetV3's Frame,Visibility,X,Y (video pixels) to out_csv."""
    tracknet = ckpts / "TrackNet_best.pt"
    inpaintnet = ckpts / "InpaintNet_best.pt"
    if not tracknet.exists():
        raise FileNotFoundError(f"{tracknet} is missing: upload the TrackNetV3 checkpoints (see server/worker/README.md)")
    save_dir = out_csv.parent / "tracknet"
    cmd = [sys.executable, "predict.py", "--video_file", str(video), "--tracknet_file", str(tracknet),
           "--save_dir", str(save_dir), "--batch_size", str(batch_size), "--large_video"]
    if inpaint and inpaintnet.exists():
        cmd += ["--inpaintnet_file", str(inpaintnet)]
    # predict.py imports its own modules, so it runs from the repository
    subprocess.run(cmd, cwd=repo, check=True)
    produced = save_dir / f"{video.stem}_ball.csv"
    if not produced.exists():
        raise RuntimeError(f"TrackNetV3 did not write {produced}")
    shutil.move(str(produced), out_csv)
    return out_csv
