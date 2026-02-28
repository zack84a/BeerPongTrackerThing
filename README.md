# Beer Pong TV Scoreboard (Local)

Local Node.js app with:
- `/tv` fullscreen read-only scoreboard
- `/control` mobile-friendly controller
- Express REST API + WebSocket live sync
- SQLite persistence across restarts
- Vision integration stub for future OpenCV cup-detection

## Idea Vetting (for overhead camera roadmap)

This architecture is a good fit for your goal:
- Use `/control` as the source of truth today (manual toggles + undo).
- Feed raw occupancy maps from Python/OpenCV into `/api/vision/map`.
- Confirm suggestions before applying to avoid bad detections.
- Keep event history in `game_events` so you can debug model mistakes later.

Recommended order for camera rollout:
1. Stabilize manual operation and game flow.
2. Start sending occupancy maps from OpenCV to the stub endpoint.
3. Tune confidence/thresholding while using human confirmation.
4. Later add auto-apply only for high-confidence deltas if desired.

## Stack

- Node.js + Express
- WebSocket (`ws`)
- SQLite (`better-sqlite3`)
- Vanilla HTML/CSS/JS frontend

## Data Model

SQLite tables:
- `players`
- `teams`
- `team_players`
- `queue_entries`
- `games`
- `game_events`
- `cup_states`
- `vision_suggestions`

## Run Locally

1. Install dependencies:

```bash
npm install
```

2. Start app:

```bash
npm start
```

3. Open:
- TV view: `http://localhost:3000/tv`
- Control view: `http://localhost:3000/control`

Defaults are seeded on first launch (players, teams, queue entries).

SQLite file is stored at `data/beerpong.db`.

## Core Control Actions

- `Start Game`: pulls next 2 teams from queue.
- `End Game`: choose winner side (`A` or `B`).
- `Undo Last Event`: reverts latest reversible event (`cup_toggle`, `turn_change`, `rerack`, `vision_apply`).
- `Re-rack`: apply preset (`full10`, `sixPack`, `line4`).
- Cup slots can be removed/restored by tapping on `/control`.

## Vision Integration Stub

Send occupancy map from OpenCV service:

`POST /api/vision/map`

```json
{
  "sideA": [true, true, true, true, true, true, true, true, true, true],
  "sideB": [true, true, true, true, true, true, true, true, true, false],
  "confidence": 0.88
}
```

Behavior:
- If map differs from current game state, a pending suggestion is created.
- Suggestion appears on `/control` for `Confirm` or `Reject`.
- Confirm applies cup state and logs `vision_apply` event.

## Python Vision Agent (Now Included)

Files:
- `vision/vision_calibrate.py`
- `vision/vision_service.py`
- `vision/cup_layout.py`
- `vision/config/default_calibration.json`

### 1) Install vision dependencies

```bash
cd vision
python -m venv .venv
.venv\Scripts\activate
pip install -r requirements.txt
```

### 2) Calibrate camera/table

```bash
python vision_calibrate.py --camera 0 --backend dshow --prompt-camera --output config/calibration.json
```

Flow:
- Click 4 table corners clockwise: top-left, top-right, bottom-right, bottom-left.
- Tune cup overlay in warped view:
  - Side A: `W A S D` move, `Q/E` scale
  - Side B: `I J K L` move, `U/O` scale
  - `Enter` saves, `R` resets

### 3) Run tracking service

From repo root (or adjust paths):

```bash
python vision/vision_service.py --base-url http://localhost:3000 --camera 0 --backend dshow --prompt-camera --show
```

Quick Windows helper script:

```powershell
powershell -ExecutionPolicy Bypass -File .\vision\run_vision.ps1 -Mode list
powershell -ExecutionPolicy Bypass -File .\vision\run_vision.ps1 -Mode calibrate
powershell -ExecutionPolicy Bypass -File .\vision\run_vision.ps1 -Mode track
```

What it does:
- Reads webcam frames
- Warps to calibrated top-down table view
- Estimates per-cup occupancy for 10+10 cups
- Sends stable map updates to `/api/vision/map`
- Sends heartbeat to `/api/vision/heartbeat`

### 4) Monitor in `/control`

Use the **Vision Setup** panel to see:
- online/offline heartbeat status
- camera index
- FPS
- calibration path
- last map timing and whether it changed

Use **Send Demo Suggestion** to test the confirm/reject flow without camera input.

## Useful API Endpoints

- `GET /api/state`
- `POST /api/players`
- `POST /api/teams`
- `PUT /api/teams/:id/players`
- `POST /api/queue`
- `DELETE /api/queue/:id`
- `POST /api/game/start`
- `POST /api/game/end`
- `POST /api/game/turn`
- `POST /api/game/cup-toggle`
- `POST /api/game/rerack`
- `POST /api/game/undo`
- `GET /api/vision/status`
- `POST /api/vision/heartbeat`
- `POST /api/vision/test-suggestion`
- `POST /api/vision/map`
- `GET /api/vision/suggestions`
- `POST /api/vision/suggestions/:id/confirm`
- `POST /api/vision/suggestions/:id/reject`

## Notes

- WebSocket broadcasts full state snapshots to `/tv` and `/control`.
- State persists across server restarts via SQLite.
