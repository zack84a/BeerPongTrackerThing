from __future__ import annotations

import argparse
import json
from pathlib import Path
from typing import List, Optional, Tuple

import cv2
import numpy as np

from camera_utils import list_available_cameras
from camera_utils import open_camera
from camera_utils import read_frame_with_retry
from cup_layout import get_cup_points


PointF = Tuple[float, float]


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Beer pong table camera calibration")
    parser.add_argument("--camera", type=int, default=0, help="OpenCV camera index")
    parser.add_argument(
        "--backend",
        choices=("auto", "dshow", "msmf"),
        default="auto",
        help="OpenCV video backend on Windows",
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=Path("vision/config/calibration.json"),
        help="Calibration output path",
    )
    parser.add_argument("--width", type=int, default=1200, help="Warped output width")
    parser.add_argument("--height", type=int, default=600, help="Warped output height")
    parser.add_argument("--cup-radius", type=int, default=22, help="Cup circle radius in warped pixels")
    parser.add_argument("--list-cameras", action="store_true", help="List camera indexes and exit")
    parser.add_argument("--prompt-camera", action="store_true", help="Prompt for camera index from available cameras")
    parser.add_argument("--max-camera-index", type=int, default=8, help="Highest camera index to probe")
    return parser.parse_args()


def pick_corners(frame: np.ndarray) -> List[PointF]:
    points: List[PointF] = []
    win = "Calibration - select corners"

    def on_click(event: int, x: int, y: int, _flags: int, _param: object) -> None:
        if event == cv2.EVENT_LBUTTONDOWN and len(points) < 4:
            points.append((float(x), float(y)))

    cv2.namedWindow(win)
    cv2.setMouseCallback(win, on_click)

    while True:
        vis = frame.copy()
        labels = ["Top-left", "Top-right", "Bottom-right", "Bottom-left"]
        cv2.putText(vis, "Click 4 corners clockwise. Press R to reset, Enter to continue.", (20, 35), cv2.FONT_HERSHEY_SIMPLEX, 0.75, (255, 220, 80), 2)
        for i, p in enumerate(points):
            cv2.circle(vis, (int(p[0]), int(p[1])), 8, (0, 220, 255), -1)
            cv2.putText(vis, labels[i], (int(p[0]) + 10, int(p[1]) - 8), cv2.FONT_HERSHEY_SIMPLEX, 0.55, (0, 220, 255), 2)
        cv2.imshow(win, vis)
        key = cv2.waitKey(16) & 0xFF
        if key in (13, 10) and len(points) == 4:
            break
        if key in (ord("r"), ord("R")):
            points.clear()
        if key == 27:
            raise KeyboardInterrupt("Calibration canceled.")
    cv2.destroyWindow(win)
    return points


def tune_layout(
    frame: np.ndarray, corners: List[PointF], warp_w: int, warp_h: int, cup_radius: int
) -> dict:
    src = np.array(corners, dtype=np.float32)
    dst = np.array([(0, 0), (warp_w - 1, 0), (warp_w - 1, warp_h - 1), (0, warp_h - 1)], dtype=np.float32)
    matrix = cv2.getPerspectiveTransform(src, dst)
    adjustments = {
        "A": {"dx": 0.0, "dy": 0.0, "scale": 1.0},
        "B": {"dx": 0.0, "dy": 0.0, "scale": 1.0},
    }
    step_xy = 0.0025
    step_scale = 0.01
    win = "Calibration - tune cup overlay"

    while True:
        warped = cv2.warpPerspective(frame, matrix, (warp_w, warp_h))
        points = get_cup_points(warp_w, warp_h, adjustments)
        vis = warped.copy()
        cv2.putText(vis, "A side: WASD move, Q/E scale", (16, 26), cv2.FONT_HERSHEY_SIMPLEX, 0.65, (255, 220, 80), 2)
        cv2.putText(vis, "B side: IJKL move, U/O scale", (16, 52), cv2.FONT_HERSHEY_SIMPLEX, 0.65, (255, 220, 80), 2)
        cv2.putText(vis, "Enter save, R reset, Esc cancel", (16, 78), cv2.FONT_HERSHEY_SIMPLEX, 0.65, (255, 220, 80), 2)

        for side in ("A", "B"):
            color = (70, 90, 255) if side == "A" else (255, 140, 50)
            for idx, pt in enumerate(points[side]):
                cv2.circle(vis, pt, cup_radius, color, 2)
                cv2.putText(vis, str(idx + 1), (pt[0] - 8, pt[1] + 6), cv2.FONT_HERSHEY_SIMPLEX, 0.55, color, 2)

        cv2.imshow(win, vis)
        key = cv2.waitKey(16) & 0xFF
        if key in (13, 10):
            break
        if key == 27:
            raise KeyboardInterrupt("Calibration canceled.")
        if key in (ord("r"), ord("R")):
            adjustments = {
                "A": {"dx": 0.0, "dy": 0.0, "scale": 1.0},
                "B": {"dx": 0.0, "dy": 0.0, "scale": 1.0},
            }

        if key == ord("a"):
            adjustments["A"]["dx"] -= step_xy
        elif key == ord("d"):
            adjustments["A"]["dx"] += step_xy
        elif key == ord("w"):
            adjustments["A"]["dy"] -= step_xy
        elif key == ord("s"):
            adjustments["A"]["dy"] += step_xy
        elif key == ord("q"):
            adjustments["A"]["scale"] = max(0.75, adjustments["A"]["scale"] - step_scale)
        elif key == ord("e"):
            adjustments["A"]["scale"] = min(1.35, adjustments["A"]["scale"] + step_scale)
        elif key == ord("j"):
            adjustments["B"]["dx"] -= step_xy
        elif key == ord("l"):
            adjustments["B"]["dx"] += step_xy
        elif key == ord("i"):
            adjustments["B"]["dy"] -= step_xy
        elif key == ord("k"):
            adjustments["B"]["dy"] += step_xy
        elif key == ord("u"):
            adjustments["B"]["scale"] = max(0.75, adjustments["B"]["scale"] - step_scale)
        elif key == ord("o"):
            adjustments["B"]["scale"] = min(1.35, adjustments["B"]["scale"] + step_scale)

    cv2.destroyWindow(win)
    return adjustments


def main() -> None:
    args = parse_args()
    if hasattr(cv2, "setLogLevel"):
        try:
            cv2.setLogLevel(2)
        except Exception:
            pass

    cameras = list_available_cameras(args.max_camera_index, args.backend)
    if args.list_cameras:
        if cameras:
            print("Available camera indexes:", ", ".join(str(c) for c in cameras))
        else:
            print(f"No cameras found with backend={args.backend}.")
        return

    if args.prompt_camera:
        if not cameras:
            raise RuntimeError(
                f"No cameras found with backend={args.backend}. "
                "Try --backend dshow or plug in a camera."
            )
        print("Available camera indexes:", ", ".join(str(c) for c in cameras))
        selected = input(f"Choose camera index [{args.camera}]: ").strip()
        if selected:
            args.camera = int(selected)
        elif args.camera not in cameras:
            args.camera = cameras[0]

    cap = open_camera(args.camera, args.backend)
    if not cap.isOpened():
        raise RuntimeError(
            f"Could not open camera index {args.camera} (backend={args.backend}). "
            "Try --backend dshow or a different --camera index."
        )

    ok, frame = read_frame_with_retry(cap, retries=30, delay_ms=60)
    cap.release()
    if not ok or frame is None:
        raise RuntimeError(
            f"Camera opened but no frame could be grabbed (index={args.camera}, backend={args.backend}). "
            "Close other camera apps and retry."
        )

    corners = pick_corners(frame)
    side_adjustments = tune_layout(frame, corners, args.width, args.height, args.cup_radius)

    payload = {
        "version": 1,
        "warp": {"width": args.width, "height": args.height},
        "corners": corners,
        "cup_radius": args.cup_radius,
        "side_adjustments": side_adjustments,
    }

    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    print(f"Saved calibration to {args.output}")


if __name__ == "__main__":
    main()
