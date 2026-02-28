from __future__ import annotations

from typing import Dict, List, Tuple


Point = Tuple[int, int]


BASE_A_NORM = [
    (0.40, 0.50),
    (0.36, 0.44),
    (0.36, 0.56),
    (0.32, 0.38),
    (0.32, 0.50),
    (0.32, 0.62),
    (0.28, 0.32),
    (0.28, 0.44),
    (0.28, 0.56),
    (0.28, 0.68),
]
BASE_B_NORM = [(1.0 - x, y) for (x, y) in BASE_A_NORM]
SIDE_CENTERS = {
    "A": (0.33, 0.50),
    "B": (0.67, 0.50),
}


def _apply_adjustments(
    norm_points: List[Tuple[float, float]],
    side: str,
    width: int,
    height: int,
    side_adjustments: Dict[str, Dict[str, float]],
) -> List[Point]:
    adj = side_adjustments.get(side, {})
    dx = float(adj.get("dx", 0))
    dy = float(adj.get("dy", 0))
    scale = float(adj.get("scale", 1.0))
    cx, cy = SIDE_CENTERS[side]

    out: List[Point] = []
    for x_norm, y_norm in norm_points:
        sx = (x_norm - cx) * scale + cx + dx
        sy = (y_norm - cy) * scale + cy + dy
        out.append((int(sx * width), int(sy * height)))
    return out


def get_cup_points(width: int, height: int, side_adjustments: Dict[str, Dict[str, float]]) -> Dict[str, List[Point]]:
    return {
        "A": _apply_adjustments(BASE_A_NORM, "A", width, height, side_adjustments),
        "B": _apply_adjustments(BASE_B_NORM, "B", width, height, side_adjustments),
    }
