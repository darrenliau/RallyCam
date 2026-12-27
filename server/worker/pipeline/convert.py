"""Pure helpers (numpy only) that turn model output into what RallyCam's TypeScript expects. Kept apart from the models so they can be tested anywhere."""
import math

import numpy as np

# COCO's 17 keypoints, in order: nose, eyes (2), ears (2), shoulders, elbows, wrists, hips, knees, ankles (left then right each).
# RallyCam's pose.ts JOINTS are nose, then the left/right pairs from the shoulders down: COCO without the eyes and ears.
COCO_TO_RALLYCAM = [0, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]


def keypoint_confidence(score: float) -> float:
    """Keypoint R-CNN gives each joint a heatmap score (a logit, roughly -5 to 15). pose.ts wants 0..1 and drops joints under 0.25.
    A score of 1 maps to 0.5 and about -0.1 to 0.25. Untuned: check it against the stick figures on real footage."""
    return 1.0 / (1.0 + math.exp(-(score - 1.0)))


def person_record(box, keypoints, kp_scores, score, frame_w, frame_h, look=None):
    """One person as replay.ts PersonFound: box and joints as fractions of the frame, confidence 0..1, shirt colour as [Y, Cb, Cr].
    box: x1, y1, x2, y2 in pixels. keypoints: 17 x (x, y, visibility) in pixels. kp_scores: 17 scores."""
    x1, y1, x2, y2 = [float(v) for v in box]
    rec = {
        "x": round(x1 / frame_w, 5), "y": round(y1 / frame_h, 5),
        "w": round((x2 - x1) / frame_w, 5), "h": round((y2 - y1) / frame_h, 5),
        "score": round(float(score), 3),
    }
    if look is not None:
        rec["look"] = [round(float(v), 1) for v in look]
    if keypoints is not None:
        kp = []
        for j in COCO_TO_RALLYCAM:
            kp += [round(float(keypoints[j][0]) / frame_w, 5), round(float(keypoints[j][1]) / frame_h, 5), round(keypoint_confidence(float(kp_scores[j])), 3)]
        rec["kp"] = kp
    return rec


def torso_look(rgb: np.ndarray, box):
    """Average shirt colour, as the phone measured it (CaptureController.torsoColour): the middle half of the box across, from 20% to
    55% of its height down, as [luma, Cb, Cr] 0..255. rgb is H x W x 3 uint8. None when the box is off the picture."""
    h, w = rgb.shape[:2]
    x1, y1, x2, y2 = [float(v) for v in box]
    bw, bh = x2 - x1, y2 - y1
    xa, xb = max(0, int(x1 + 0.25 * bw)), min(w - 1, int(x2 - 0.25 * bw))
    ya, yb = max(0, int(y1 + 0.2 * bh)), min(h - 1, int(y1 + 0.55 * bh))
    if xb <= xa or yb <= ya:
        return None
    patch = rgb[ya:yb + 1:2, xa:xb + 1:2].reshape(-1, 3).astype(np.float64)
    if not len(patch):
        return None
    r, g, b = patch.mean(axis=0)
    return (0.299 * r + 0.587 * g + 0.114 * b, 128 - 0.168736 * r - 0.331264 * g + 0.5 * b, 128 + 0.5 * r - 0.418688 * g - 0.081312 * b)


def frames_to_sample(fps: float, n_frames: int, sample_fps: float):
    """Indexes of the frames to look at, `sample_fps` times a second (every frame when sample_fps >= fps)."""
    if sample_fps >= fps:
        return list(range(n_frames))
    step = fps / sample_fps
    out, k = [], 0.0
    while round(k) < n_frames:
        out.append(int(round(k)))
        k += step
    return sorted(set(out))
