"""python -m unittest discover -s tests (from server/worker). Needs numpy only."""
import unittest

import numpy as np

from pipeline.convert import COCO_TO_RALLYCAM, frames_to_sample, keypoint_confidence, person_record, torso_look


class Convert(unittest.TestCase):
    def test_joint_order_matches_pose_ts(self):
        coco = ["nose", "lEye", "rEye", "lEar", "rEar", "lShoulder", "rShoulder", "lElbow", "rElbow", "lWrist", "rWrist",
                "lHip", "rHip", "lKnee", "rKnee", "lAnkle", "rAnkle"]
        pose_ts = ["nose", "lShoulder", "rShoulder", "lElbow", "rElbow", "lWrist", "rWrist", "lHip", "rHip", "lKnee", "rKnee", "lAnkle", "rAnkle"]
        self.assertEqual([coco[i] for i in COCO_TO_RALLYCAM], pose_ts)

    def test_confidence(self):
        self.assertAlmostEqual(keypoint_confidence(1.0), 0.5)
        self.assertLess(keypoint_confidence(-3), 0.25)
        self.assertGreater(keypoint_confidence(5), 0.95)

    def test_person_record(self):
        kps = [[100 + j, 50 + j, 1] for j in range(17)]
        r = person_record([96, 27, 192, 297], kps, [3.0] * 17, 0.91, 960, 540, (120, 128, 128))
        self.assertEqual((r["x"], r["y"], r["w"], r["h"]), (0.1, 0.05, 0.1, 0.5))
        self.assertEqual(len(r["kp"]), 39)
        self.assertAlmostEqual(r["kp"][3], 105 / 960, places=4)   # left shoulder is COCO 5
        self.assertEqual(r["look"], [120.0, 128.0, 128.0])

    def test_torso_colour_of_a_red_shirt(self):
        img = np.zeros((100, 100, 3), dtype=np.uint8)
        img[:, :] = (255, 0, 0)
        y, cb, cr = torso_look(img, [10, 10, 90, 90])
        self.assertAlmostEqual(y, 76.2, places=1)
        self.assertGreater(cr, 200)
        self.assertIsNone(torso_look(img, [200, 200, 300, 300]))

    def test_sampling(self):
        self.assertEqual(frames_to_sample(60, 60, 15), list(range(0, 60, 4)))
        self.assertEqual(frames_to_sample(30, 5, 60), [0, 1, 2, 3, 4])


if __name__ == "__main__":
    unittest.main()
