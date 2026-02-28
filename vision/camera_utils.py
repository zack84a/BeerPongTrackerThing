from __future__ import annotations

from typing import List, Optional, Tuple

import cv2
import numpy as np


def resolve_backend(name: str) -> Optional[int]:
    if name == "dshow":
        return cv2.CAP_DSHOW
    if name == "msmf":
        return cv2.CAP_MSMF
    return None


def open_camera(index: int, backend_name: str) -> cv2.VideoCapture:
    if backend_name != "auto":
        backend = resolve_backend(backend_name)
        cap = cv2.VideoCapture(index, backend) if backend is not None else cv2.VideoCapture(index)
        return cap

    for candidate in (cv2.CAP_DSHOW, cv2.CAP_MSMF):
        cap = cv2.VideoCapture(index, candidate)
        if cap.isOpened():
            return cap
        cap.release()
    return cv2.VideoCapture(index)


def read_frame_with_retry(cap: cv2.VideoCapture, retries: int = 30, delay_ms: int = 60) -> Tuple[bool, Optional[np.ndarray]]:
    for _ in range(retries):
        ok, frame = cap.read()
        if ok and frame is not None:
            return True, frame
        cv2.waitKey(delay_ms)
    return False, None


def list_available_cameras(max_index: int, backend_name: str) -> List[int]:
    found: List[int] = []
    for idx in range(max_index + 1):
        cap = open_camera(idx, backend_name)
        if not cap.isOpened():
            cap.release()
            continue
        ok, _ = read_frame_with_retry(cap, retries=8, delay_ms=40)
        cap.release()
        if ok:
            found.append(idx)
    return found
