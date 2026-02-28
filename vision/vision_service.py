from __future__ import annotations

import argparse
import json
import time
from collections import deque
from pathlib import Path
from typing import Deque, Dict, List, Tuple

import cv2
import numpy as np
import requests

from camera_utils import list_available_cameras
from camera_utils import open_camera
from camera_utils import read_frame_with_retry
from cup_layout import get_cup_points


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Beer pong vision tracking service")
    parser.add_argument("--base-url", default="http://localhost:3000", help="Scoreboard server base URL")
    parser.add_argument("--camera", type=int, default=0, help="OpenCV camera index")
    parser.add_argument(
        "--backend",
        choices=("auto", "dshow", "msmf"),
        default="auto",
        help="OpenCV video backend on Windows",
    )
    parser.add_argument("--agent-id", default="vision-agent-1", help="Agent identifier")
    parser.add_argument(
        "--calibration",
        type=Path,
        default=Path("vision/config/calibration.json"),
        help="Calibration file path",
    )
    parser.add_argument(
        "--fallback-calibration",
        type=Path,
        default=Path("vision/config/default_calibration.json"),
        help="Fallback calibration file path",
    )
    parser.add_argument("--stable-frames", type=int, default=8, help="Frames required before posting a new map")
    parser.add_argument("--post-cooldown-ms", type=int, default=600, help="Minimum time between post attempts")
    parser.add_argument("--heartbeat-seconds", type=float, default=3.0, help="Heartbeat interval seconds")
    parser.add_argument("--cup-score-threshold", type=float, default=0.23, help="Present threshold (0-1)")
    parser.add_argument("--show", action="store_true", help="Show debug camera window")
    parser.add_argument("--dry-run", action="store_true", help="Do not post map updates, only heartbeat")
    parser.add_argument("--list-cameras", action="store_true", help="List camera indexes and exit")
    parser.add_argument("--prompt-camera", action="store_true", help="Prompt for camera index from available cameras")
    parser.add_argument("--max-camera-index", type=int, default=8, help="Highest camera index to probe")
    return parser.parse_args()


def load_calibration(primary: Path, fallback: Path) -> dict:
    path = primary if primary.exists() else fallback
    if not path.exists():
        raise FileNotFoundError(f"No calibration file found at {primary} or {fallback}")
    with path.open("r", encoding="utf-8") as f:
        payload = json.load(f)
    payload["_loaded_from"] = str(path)
    return payload


def build_transform(calibration: dict) -> Tuple[np.ndarray, int, int]:
    warp = calibration.get("warp", {})
    width = int(warp.get("width", 1200))
    height = int(warp.get("height", 600))
    src = np.array(calibration["corners"], dtype=np.float32)
    dst = np.array([(0, 0), (width - 1, 0), (width - 1, height - 1), (0, height - 1)], dtype=np.float32)
    matrix = cv2.getPerspectiveTransform(src, dst)
    return matrix, width, height


def circle_mask(shape: Tuple[int, int], center: Tuple[int, int], radius: int) -> np.ndarray:
    mask = np.zeros(shape, dtype=np.uint8)
    cv2.circle(mask, center, radius, 255, -1)
    return mask


def detect_map(warped: np.ndarray, points: Dict[str, List[Tuple[int, int]]], radius: int, threshold: float) -> Tuple[dict, float, list]:
    gray = cv2.cvtColor(warped, cv2.COLOR_BGR2GRAY)
    hsv = cv2.cvtColor(warped, cv2.COLOR_BGR2HSV)
    edges = cv2.Canny(gray, 80, 160)
    scores = []
    occupancy = {"sideA": [], "sideB": []}
    debug_rows = []

    for side_name, key in (("A", "sideA"), ("B", "sideB")):
        for idx, center in enumerate(points[side_name]):
            mask = circle_mask(gray.shape, center, radius)
            pix = np.where(mask > 0)
            if len(pix[0]) == 0:
                occupancy[key].append(False)
                scores.append(0.0)
                debug_rows.append((side_name, idx, 0.0, False))
                continue

            sat = float(np.mean(hsv[:, :, 1][pix])) / 255.0
            val = float(np.mean(hsv[:, :, 2][pix])) / 255.0
            edge = float(np.mean(edges[pix] > 0))

            # Heuristic score: cup rims/textures increase edge + saturation.
            score = edge * 0.56 + sat * 0.30 + (1.0 - val) * 0.14
            present = score >= threshold

            occupancy[key].append(present)
            scores.append(abs(score - threshold))
            debug_rows.append((side_name, idx, score, present))

    confidence = float(np.clip(np.mean(scores) / 0.4, 0.0, 1.0))
    return occupancy, confidence, debug_rows


def post_json(session: requests.Session, url: str, body: dict, timeout: float = 1.2) -> None:
    try:
        session.post(url, json=body, timeout=timeout)
    except requests.RequestException:
        pass


def main() -> None:
    args = parse_args()
    if hasattr(cv2, "setLogLevel"):
        try:
            cv2.setLogLevel(2)
        except Exception:
            pass
    calibration = load_calibration(args.calibration, args.fallback_calibration)
    matrix, warp_w, warp_h = build_transform(calibration)
    side_adjustments = calibration.get(
        "side_adjustments",
        {"A": {"dx": 0.0, "dy": 0.0, "scale": 1.0}, "B": {"dx": 0.0, "dy": 0.0, "scale": 1.0}},
    )
    cup_radius = int(calibration.get("cup_radius", 22))
    cup_points = get_cup_points(warp_w, warp_h, side_adjustments)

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
    ok, _first = read_frame_with_retry(cap, retries=25, delay_ms=60)
    if not ok:
        cap.release()
        raise RuntimeError(
            f"Camera opened but no frames were readable (index={args.camera}, backend={args.backend}). "
            "Close other apps using the webcam and retry."
        )

    session = requests.Session()
    history: Deque[Tuple[Tuple[bool, ...], Tuple[bool, ...]]] = deque(maxlen=max(2, args.stable_frames))
    last_sent: Tuple[Tuple[bool, ...], Tuple[bool, ...]] | None = None
    last_post_t = 0.0
    last_heartbeat_t = 0.0
    frame_count = 0
    fps = 0.0
    fps_window_t = time.perf_counter()

    print(f"Vision service started. Agent: {args.agent_id}. Server: {args.base_url}")
    print(f"Calibration: {calibration['_loaded_from']}")
    print("Press Ctrl+C to stop.")

    try:
        while True:
            ok, frame = cap.read()
            if not ok:
                time.sleep(0.05)
                continue
            warped = cv2.warpPerspective(frame, matrix, (warp_w, warp_h))
            occupancy, confidence, debug_rows = detect_map(
                warped=warped,
                points=cup_points,
                radius=cup_radius,
                threshold=args.cup_score_threshold,
            )

            candidate = (tuple(occupancy["sideA"]), tuple(occupancy["sideB"]))
            history.append(candidate)
            stable = len(history) == history.maxlen and all(h == history[0] for h in history)
            now = time.perf_counter()

            if stable and history[0] != last_sent and (now - last_post_t) * 1000 >= args.post_cooldown_ms:
                body = {
                    "sideA": list(history[0][0]),
                    "sideB": list(history[0][1]),
                    "confidence": confidence,
                }
                if not args.dry_run:
                    post_json(session, f"{args.base_url}/api/vision/map", body)
                last_sent = history[0]
                last_post_t = now

            frame_count += 1
            if now - fps_window_t >= 1.0:
                fps = frame_count / (now - fps_window_t)
                frame_count = 0
                fps_window_t = now

            if now - last_heartbeat_t >= args.heartbeat_seconds:
                status_message = "tracking"
                if args.dry_run:
                    status_message = "dry-run tracking"
                post_json(
                    session,
                    f"{args.base_url}/api/vision/heartbeat",
                    {
                        "agentId": args.agent_id,
                        "cameraIndex": args.camera,
                        "calibrationPath": str(calibration["_loaded_from"]),
                        "fps": fps,
                        "statusMessage": status_message,
                    },
                )
                last_heartbeat_t = now

            if args.show:
                vis = warped.copy()
                for side in ("A", "B"):
                    side_color = (50, 100, 250) if side == "A" else (240, 160, 60)
                    key = "sideA" if side == "A" else "sideB"
                    for i, pt in enumerate(cup_points[side]):
                        present = occupancy[key][i]
                        color = side_color if present else (120, 120, 120)
                        cv2.circle(vis, pt, cup_radius, color, 2)
                        cv2.putText(vis, str(i + 1), (pt[0] - 8, pt[1] + 6), cv2.FONT_HERSHEY_SIMPLEX, 0.5, color, 2)

                cv2.putText(vis, f"FPS: {fps:0.1f}", (14, 24), cv2.FONT_HERSHEY_SIMPLEX, 0.65, (255, 220, 80), 2)
                cv2.putText(vis, f"Conf: {confidence:0.2f}", (14, 48), cv2.FONT_HERSHEY_SIMPLEX, 0.65, (255, 220, 80), 2)
                cv2.putText(vis, "Press Q to quit", (14, 72), cv2.FONT_HERSHEY_SIMPLEX, 0.65, (255, 220, 80), 2)
                cv2.imshow("Beer Pong Vision Debug", vis)
                if cv2.waitKey(1) & 0xFF in (ord("q"), ord("Q")):
                    break
    finally:
        cap.release()
        cv2.destroyAllWindows()
        post_json(
            session,
            f"{args.base_url}/api/vision/heartbeat",
            {
                "agentId": args.agent_id,
                "cameraIndex": args.camera,
                "calibrationPath": str(calibration["_loaded_from"]),
                "fps": 0.0,
                "statusMessage": "stopped",
            },
        )


if __name__ == "__main__":
    main()
