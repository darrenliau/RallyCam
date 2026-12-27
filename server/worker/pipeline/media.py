"""Reading the upload: what the video is, and its sound."""
import json
import subprocess
from pathlib import Path


def probe(video: Path) -> dict:
    """width, height, fps, duration (s), frames and whether there is sound, from ffprobe."""
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "stream=codec_type,width,height,avg_frame_rate,nb_frames:format=duration", "-of", "json", str(video)],
        check=True, capture_output=True, text=True,
    ).stdout
    j = json.loads(out)
    v = next(s for s in j["streams"] if s.get("codec_type") == "video")
    num, den = (int(x) for x in v.get("avg_frame_rate", "0/1").split("/"))
    fps = num / den if den else 0.0
    duration = float(j["format"]["duration"])
    frames = int(v["nb_frames"]) if str(v.get("nb_frames", "")).isdigit() else round(duration * fps)
    return {
        "width": int(v["width"]), "height": int(v["height"]), "fps": fps, "duration": duration, "frames": frames,
        "has_audio": any(s.get("codec_type") == "audio" for s in j["streams"]),
    }


def extract_audio(video: Path, out: Path, rate: int = 16000) -> bool:
    """The sound as mono 32-bit floats at `rate` (what tools/server-analysis.ts reads). False when there is no sound."""
    r = subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", str(video), "-vn", "-ac", "1", "-ar", str(rate), "-f", "f32le", str(out)], capture_output=True)
    return r.returncode == 0 and out.exists() and out.stat().st_size > 0
