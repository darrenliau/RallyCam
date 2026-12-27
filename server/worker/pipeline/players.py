"""The people and their body pose: torchvision's Keypoint R-CNN (BSD licence, COCO weights), on a few frames a second.

The phone's tracker (src/analysis/tracker.ts) was tuned on about 15 looks a second (a player may go unseen for 30 of them), so that
is the default here too. Each analysed frame becomes one line of players.jsonl (see tools/server-analysis.ts)."""
import json
from pathlib import Path

import cv2
import numpy as np
import torch
from torchvision.models.detection import KeypointRCNN_ResNet50_FPN_Weights, keypointrcnn_resnet50_fpn

from .convert import frames_to_sample, person_record, torso_look

MIN_SCORE = 0.3   # tracker.ts drops people under 0.4 itself; keep a little more so its own threshold decides


def load_model(device: str):
    model = keypointrcnn_resnet50_fpn(weights=KeypointRCNN_ResNet50_FPN_Weights.COCO_V1)
    return model.eval().to(device)


def detect_players(video: Path, out_jsonl: Path, fps: float, n_frames: int, sample_fps: float = 15.0, device: str = "cuda", batch: int = 8) -> int:
    """Finds people and their joints in `sample_fps` frames a second. Returns the number of frames analysed."""
    model = load_model(device)
    wanted = set(frames_to_sample(fps, n_frames, sample_fps))
    cap = cv2.VideoCapture(str(video))
    w, h = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)), int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
    done = 0
    pending: list[tuple[int, np.ndarray]] = []

    def flush(f):
        nonlocal done
        if not pending:
            return
        tensors = [torch.from_numpy(rgb).permute(2, 0, 1).float().div(255).to(device) for _, rgb in pending]
        with torch.no_grad():
            outs = model(tensors)
        for (idx, rgb), o in zip(pending, outs):
            people = []
            for k in range(len(o["scores"])):
                s = float(o["scores"][k])
                if s < MIN_SCORE:
                    continue
                box = o["boxes"][k].tolist()
                people.append(person_record(box, o["keypoints"][k].tolist(), o["keypoints_scores"][k].tolist(), s, w, h, torso_look(rgb, box)))
            f.write(json.dumps({"t": round(idx / fps, 4), "people": people}) + "\n")
            done += 1
        pending.clear()

    with open(out_jsonl, "w") as f:
        idx = 0
        while True:
            ok, bgr = cap.read()
            if not ok:
                break
            if idx in wanted:
                pending.append((idx, cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)))
                if len(pending) >= batch:
                    flush(f)
            idx += 1
        flush(f)
    cap.release()
    return done
