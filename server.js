const fs = require("fs");
const path = require("path");
const http = require("http");
const express = require("express");
const cors = require("cors");
const Database = require("better-sqlite3");
const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 3000;
const dbDir = path.join(__dirname, "data");
const dbPath = path.join(dbDir, "beerpong.db");
fs.mkdirSync(dbDir, { recursive: true });

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const server = http.createServer(app);
const wss = new WebSocketServer({ server });
const db = new Database(dbPath);

const CUP_COUNT = 10;
const REVERSIBLE_EVENTS = ["cup_toggle", "rerack", "vision_apply", "turn_change"];
const VISION_STALE_MS = 15000;
const visionAgent = {
  agentId: null,
  cameraIndex: null,
  calibrationPath: null,
  fps: null,
  statusMessage: null,
  lastHeartbeatAt: null,
  lastMapAt: null,
  lastMapChanged: null,
  lastConfidence: null
};

function nowIso() {
  return new Date().toISOString();
}

function parseJSON(value, fallback) {
  try {
    return JSON.parse(value);
  } catch (_err) {
    return fallback;
  }
}

function validateCupMap(map) {
  return Array.isArray(map) && map.length === CUP_COUNT && map.every((v) => typeof v === "boolean");
}

function ensureSchema() {
  db.exec(`
    PRAGMA journal_mode = WAL;

    CREATE TABLE IF NOT EXISTS players (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS teams (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS team_players (
      team_id INTEGER NOT NULL,
      player_id INTEGER NOT NULL,
      PRIMARY KEY(team_id, player_id),
      FOREIGN KEY(team_id) REFERENCES teams(id) ON DELETE CASCADE,
      FOREIGN KEY(player_id) REFERENCES players(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS queue_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      team_id INTEGER NOT NULL,
      position INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY(team_id) REFERENCES teams(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS games (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      team_a_id INTEGER NOT NULL,
      team_b_id INTEGER NOT NULL,
      status TEXT NOT NULL,
      winner_team_id INTEGER,
      started_at TEXT NOT NULL,
      ended_at TEXT,
      turn_side TEXT NOT NULL DEFAULT 'A',
      FOREIGN KEY(team_a_id) REFERENCES teams(id),
      FOREIGN KEY(team_b_id) REFERENCES teams(id),
      FOREIGN KEY(winner_team_id) REFERENCES teams(id)
    );

    CREATE TABLE IF NOT EXISTS game_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      game_id INTEGER NOT NULL,
      event_type TEXT NOT NULL,
      event_data TEXT NOT NULL,
      is_undone INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      FOREIGN KEY(game_id) REFERENCES games(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS cup_states (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      game_id INTEGER NOT NULL,
      side TEXT NOT NULL,
      slot_index INTEGER NOT NULL,
      present INTEGER NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(game_id, side, slot_index),
      FOREIGN KEY(game_id) REFERENCES games(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS vision_suggestions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      game_id INTEGER NOT NULL,
      map_data TEXT NOT NULL,
      confidence REAL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL,
      resolved_at TEXT,
      FOREIGN KEY(game_id) REFERENCES games(id) ON DELETE CASCADE
    );
  `);
}

function seedDefaults() {
  const teamCount = db.prepare("SELECT COUNT(1) AS c FROM teams").get().c;
  if (teamCount > 0) {
    return;
  }

  const playerNames = ["Zack", "Maya", "Chris", "Nina", "Sam", "Leo", "Ari", "Jules"];
  const teamNames = ["Red Rockets", "Blue Barrage", "Green Giants", "Gold Grip"];
  const insertPlayer = db.prepare("INSERT INTO players(name, created_at) VALUES (?, ?)");
  const insertTeam = db.prepare("INSERT INTO teams(name, created_at) VALUES (?, ?)");
  const link = db.prepare("INSERT INTO team_players(team_id, player_id) VALUES (?, ?)");
  const queueInsert = db.prepare("INSERT INTO queue_entries(team_id, position, created_at) VALUES (?, ?, ?)");
  const createdAt = nowIso();

  const playerIds = playerNames.map((name) => insertPlayer.run(name, createdAt).lastInsertRowid);
  const teamIds = teamNames.map((name) => insertTeam.run(name, createdAt).lastInsertRowid);

  teamIds.forEach((teamId, i) => {
    link.run(teamId, playerIds[i * 2]);
    link.run(teamId, playerIds[i * 2 + 1]);
  });

  teamIds.forEach((teamId, index) => {
    queueInsert.run(teamId, index + 1, createdAt);
  });
}

function normalizeQueuePositions() {
  const rows = db.prepare("SELECT id FROM queue_entries ORDER BY position ASC, id ASC").all();
  const update = db.prepare("UPDATE queue_entries SET position = ? WHERE id = ?");
  const tx = db.transaction(() => {
    rows.forEach((row, idx) => update.run(idx + 1, row.id));
  });
  tx();
}

function getQueue() {
  return db.prepare(`
      SELECT qe.id, qe.position, qe.created_at, t.id AS team_id, t.name AS team_name
      FROM queue_entries qe
      JOIN teams t ON t.id = qe.team_id
      ORDER BY qe.position ASC, qe.id ASC
    `).all();
}

function getTeams() {
  const teams = db.prepare("SELECT id, name, created_at FROM teams ORDER BY name ASC").all();
  const playersByTeam = db.prepare(`
      SELECT tp.team_id, p.id, p.name
      FROM team_players tp
      JOIN players p ON p.id = tp.player_id
      ORDER BY p.name ASC
    `).all();
  const map = new Map();
  playersByTeam.forEach((row) => {
    if (!map.has(row.team_id)) map.set(row.team_id, []);
    map.get(row.team_id).push({ id: row.id, name: row.name });
  });
  return teams.map((team) => ({ ...team, players: map.get(team.id) || [] }));
}

function getPlayers() {
  return db.prepare("SELECT id, name, created_at FROM players ORDER BY name ASC").all();
}

function getActiveGameRow() {
  return db.prepare(`
      SELECT g.*,
        ta.name AS team_a_name,
        tb.name AS team_b_name,
        wt.name AS winner_name
      FROM games g
      JOIN teams ta ON ta.id = g.team_a_id
      JOIN teams tb ON tb.id = g.team_b_id
      LEFT JOIN teams wt ON wt.id = g.winner_team_id
      WHERE g.status = 'active'
      ORDER BY g.started_at DESC
      LIMIT 1
    `).get();
}

function getCupMap(gameId) {
  const rows = db.prepare(`
      SELECT side, slot_index, present
      FROM cup_states
      WHERE game_id = ?
      ORDER BY side, slot_index ASC
    `).all(gameId);
  const map = {
    sideA: new Array(CUP_COUNT).fill(true),
    sideB: new Array(CUP_COUNT).fill(true)
  };
  rows.forEach((row) => {
    const sideKey = row.side === "A" ? "sideA" : "sideB";
    map[sideKey][row.slot_index] = !!row.present;
  });
  return map;
}

function remainingCount(sideMap) {
  return sideMap.filter(Boolean).length;
}

function getEvents(gameId, limit = 15) {
  const rows = db.prepare(`
      SELECT id, event_type, event_data, is_undone, created_at
      FROM game_events
      WHERE game_id = ?
      ORDER BY id DESC
      LIMIT ?
    `).all(gameId, limit);
  return rows.map((row) => ({
    id: row.id,
    eventType: row.event_type,
    data: parseJSON(row.event_data, {}),
    isUndone: !!row.is_undone,
    createdAt: row.created_at
  })).reverse();
}

function getPendingSuggestions(gameId) {
  return db.prepare(`
      SELECT id, map_data, confidence, status, created_at
      FROM vision_suggestions
      WHERE game_id = ? AND status = 'pending'
      ORDER BY id DESC
    `).all(gameId).map((row) => ({
    id: row.id,
    map: parseJSON(row.map_data, null),
    confidence: row.confidence,
    status: row.status,
    createdAt: row.created_at
  }));
}

function insertEvent(gameId, eventType, data) {
  return db.prepare(`
      INSERT INTO game_events(game_id, event_type, event_data, created_at)
      VALUES (?, ?, ?, ?)
    `).run(gameId, eventType, JSON.stringify(data), nowIso()).lastInsertRowid;
}

function setCupMap(gameId, map) {
  const update = db.prepare(`
      INSERT INTO cup_states(game_id, side, slot_index, present, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(game_id, side, slot_index)
      DO UPDATE SET present = excluded.present, updated_at = excluded.updated_at
    `);
  const updatedAt = nowIso();
  const tx = db.transaction(() => {
    map.sideA.forEach((present, slot) => update.run(gameId, "A", slot, present ? 1 : 0, updatedAt));
    map.sideB.forEach((present, slot) => update.run(gameId, "B", slot, present ? 1 : 0, updatedAt));
  });
  tx();
}

function updateSingleCup(gameId, side, slotIndex, present) {
  db.prepare(`
      INSERT INTO cup_states(game_id, side, slot_index, present, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(game_id, side, slot_index)
      DO UPDATE SET present = excluded.present, updated_at = excluded.updated_at
    `).run(gameId, side, slotIndex, present ? 1 : 0, nowIso());
}

function rerackPresetToMap(currentMap, presetName) {
  const presets = {
    full10: [true, true, true, true, true, true, true, true, true, true],
    sixPack: [true, true, true, true, true, true, false, false, false, false],
    line4: [true, true, true, true, false, false, false, false, false, false]
  };
  const pattern = presets[presetName] || presets.full10;
  return {
    sideA: pattern.slice(),
    sideB: pattern.slice(),
    previous: currentMap
  };
}

function getSnapshot() {
  normalizeQueuePositions();
  const queue = getQueue();
  const active = getActiveGameRow();
  const snapshot = {
    generatedAt: nowIso(),
    players: getPlayers(),
    teams: getTeams(),
    queue,
    onDeck: queue.slice(2, 6),
    vision: getVisionStatus(),
    activeGame: null
  };

  if (!active) {
    return snapshot;
  }

  const cups = getCupMap(active.id);
  snapshot.activeGame = {
    id: active.id,
    startedAt: active.started_at,
    turnSide: active.turn_side,
    teamA: { id: active.team_a_id, name: active.team_a_name },
    teamB: { id: active.team_b_id, name: active.team_b_name },
    score: {
      sideA: remainingCount(cups.sideA),
      sideB: remainingCount(cups.sideB)
    },
    cups,
    events: getEvents(active.id, 20),
    pendingSuggestions: getPendingSuggestions(active.id)
  };
  return snapshot;
}

function broadcastSnapshot() {
  const payload = JSON.stringify({ type: "snapshot", payload: getSnapshot() });
  wss.clients.forEach((client) => {
    if (client.readyState === 1) {
      client.send(payload);
    }
  });
}

function requireActiveGame(res) {
  const game = getActiveGameRow();
  if (!game) {
    res.status(400).json({ error: "No active game." });
    return null;
  }
  return game;
}

function jsonError(res, status, message) {
  res.status(status).json({ error: message });
}

function getVisionStatus() {
  const now = Date.now();
  const lastBeat = visionAgent.lastHeartbeatAt ? Date.parse(visionAgent.lastHeartbeatAt) : null;
  return {
    ...visionAgent,
    online: !!lastBeat && now - lastBeat <= VISION_STALE_MS,
    staleSeconds: lastBeat ? Math.max(0, Math.floor((now - lastBeat) / 1000)) : null
  };
}

ensureSchema();
seedDefaults();

app.get("/", (_req, res) => res.redirect("/control"));
app.get("/tv", (_req, res) => res.sendFile(path.join(__dirname, "public", "tv.html")));
app.get("/control", (_req, res) => res.sendFile(path.join(__dirname, "public", "control.html")));

app.get("/api/state", (_req, res) => res.json(getSnapshot()));
app.get("/api/players", (_req, res) => res.json(getPlayers()));
app.get("/api/teams", (_req, res) => res.json(getTeams()));
app.get("/api/vision/status", (_req, res) => res.json(getVisionStatus()));
app.get("/api/vision/suggestions", (req, res) => {
  const game = requireActiveGame(res);
  if (!game) return;
  res.json(getPendingSuggestions(game.id));
});

app.post("/api/players", (req, res) => {
  const name = String(req.body?.name || "").trim();
  if (!name) return jsonError(res, 400, "Player name is required.");
  try {
    const id = db.prepare("INSERT INTO players(name, created_at) VALUES (?, ?)").run(name, nowIso()).lastInsertRowid;
    broadcastSnapshot();
    return res.status(201).json({ id, name });
  } catch (err) {
    return jsonError(res, 400, `Could not create player: ${err.message}`);
  }
});

app.post("/api/teams", (req, res) => {
  const name = String(req.body?.name || "").trim();
  const playerIds = Array.isArray(req.body?.playerIds) ? req.body.playerIds : [];
  if (!name) return jsonError(res, 400, "Team name is required.");
  const insertTeam = db.prepare("INSERT INTO teams(name, created_at) VALUES (?, ?)");
  const link = db.prepare("INSERT OR IGNORE INTO team_players(team_id, player_id) VALUES (?, ?)");
  try {
    const id = db.transaction(() => {
      const teamId = insertTeam.run(name, nowIso()).lastInsertRowid;
      playerIds.forEach((playerId) => link.run(teamId, playerId));
      return teamId;
    })();
    broadcastSnapshot();
    return res.status(201).json({ id, name });
  } catch (err) {
    return jsonError(res, 400, `Could not create team: ${err.message}`);
  }
});

app.put("/api/teams/:id/players", (req, res) => {
  const teamId = Number(req.params.id);
  const playerIds = Array.isArray(req.body?.playerIds) ? req.body.playerIds.map(Number) : [];
  if (!teamId) return jsonError(res, 400, "Invalid team id.");
  const clear = db.prepare("DELETE FROM team_players WHERE team_id = ?");
  const link = db.prepare("INSERT OR IGNORE INTO team_players(team_id, player_id) VALUES (?, ?)");
  db.transaction(() => {
    clear.run(teamId);
    playerIds.forEach((pid) => link.run(teamId, pid));
  })();
  broadcastSnapshot();
  res.json({ ok: true });
});

app.post("/api/queue", (req, res) => {
  const teamId = Number(req.body?.teamId);
  if (!teamId) return jsonError(res, 400, "teamId is required.");
  const exists = db.prepare("SELECT id FROM teams WHERE id = ?").get(teamId);
  if (!exists) return jsonError(res, 404, "Team not found.");

  const already = db.prepare("SELECT id FROM queue_entries WHERE team_id = ?").get(teamId);
  if (already) return jsonError(res, 400, "Team is already in queue.");

  const nextPos = db.prepare("SELECT COALESCE(MAX(position), 0) + 1 AS p FROM queue_entries").get().p;
  const id = db.prepare(`
      INSERT INTO queue_entries(team_id, position, created_at)
      VALUES (?, ?, ?)
    `).run(teamId, nextPos, nowIso()).lastInsertRowid;
  broadcastSnapshot();
  res.status(201).json({ id, teamId });
});

app.delete("/api/queue/:id", (req, res) => {
  const id = Number(req.params.id);
  if (!id) return jsonError(res, 400, "Invalid queue entry.");
  db.prepare("DELETE FROM queue_entries WHERE id = ?").run(id);
  normalizeQueuePositions();
  broadcastSnapshot();
  res.json({ ok: true });
});

app.post("/api/game/start", (_req, res) => {
  if (getActiveGameRow()) {
    return jsonError(res, 400, "A game is already active.");
  }
  normalizeQueuePositions();
  const nextTwo = db.prepare("SELECT * FROM queue_entries ORDER BY position ASC, id ASC LIMIT 2").all();
  if (nextTwo.length < 2) {
    return jsonError(res, 400, "Need at least two teams in queue.");
  }
  const createGame = db.prepare(`
      INSERT INTO games(team_a_id, team_b_id, status, started_at, turn_side)
      VALUES (?, ?, 'active', ?, 'A')
    `);
  const deleteQueue = db.prepare("DELETE FROM queue_entries WHERE id = ?");
  const tx = db.transaction(() => {
    const gameId = createGame.run(nextTwo[0].team_id, nextTwo[1].team_id, nowIso()).lastInsertRowid;
    const fullMap = { sideA: new Array(CUP_COUNT).fill(true), sideB: new Array(CUP_COUNT).fill(true) };
    setCupMap(gameId, fullMap);
    insertEvent(gameId, "game_start", {
      teamAId: nextTwo[0].team_id,
      teamBId: nextTwo[1].team_id
    });
    deleteQueue.run(nextTwo[0].id);
    deleteQueue.run(nextTwo[1].id);
    return gameId;
  });
  const gameId = tx();
  normalizeQueuePositions();
  broadcastSnapshot();
  res.status(201).json({ gameId });
});

app.post("/api/game/end", (req, res) => {
  const game = requireActiveGame(res);
  if (!game) return;
  const winnerSide = req.body?.winnerSide;
  const winnerTeamId = winnerSide === "A" ? game.team_a_id : winnerSide === "B" ? game.team_b_id : Number(req.body?.winnerTeamId);
  if (!winnerTeamId) return jsonError(res, 400, "winnerSide (A/B) or winnerTeamId is required.");

  db.transaction(() => {
    db.prepare(`
      UPDATE games SET status = 'completed', winner_team_id = ?, ended_at = ?
      WHERE id = ?
    `).run(winnerTeamId, nowIso(), game.id);
    insertEvent(game.id, "game_end", { winnerTeamId });
  })();

  broadcastSnapshot();
  res.json({ ok: true });
});

app.post("/api/game/turn", (req, res) => {
  const game = requireActiveGame(res);
  if (!game) return;
  const side = req.body?.side;
  if (!["A", "B"].includes(side)) {
    return jsonError(res, 400, "side must be A or B.");
  }
  if (side === game.turn_side) {
    return res.json({ ok: true, unchanged: true });
  }
  db.transaction(() => {
    db.prepare("UPDATE games SET turn_side = ? WHERE id = ?").run(side, game.id);
    insertEvent(game.id, "turn_change", { from: game.turn_side, to: side });
  })();
  broadcastSnapshot();
  res.json({ ok: true });
});

app.post("/api/game/cup-toggle", (req, res) => {
  const game = requireActiveGame(res);
  if (!game) return;
  const side = req.body?.side;
  const slot = Number(req.body?.slot);
  const requested = req.body?.present;

  if (!["A", "B"].includes(side)) return jsonError(res, 400, "side must be A or B.");
  if (!Number.isInteger(slot) || slot < 0 || slot >= CUP_COUNT) {
    return jsonError(res, 400, "slot must be 0-9.");
  }

  const map = getCupMap(game.id);
  const key = side === "A" ? "sideA" : "sideB";
  const from = map[key][slot];
  const to = typeof requested === "boolean" ? requested : !from;
  if (from === to) return res.json({ ok: true, unchanged: true });

  db.transaction(() => {
    updateSingleCup(game.id, side, slot, to);
    insertEvent(game.id, "cup_toggle", { side, slot, from, to, source: "manual" });
  })();

  broadcastSnapshot();
  res.json({ ok: true, side, slot, present: to });
});

app.post("/api/game/rerack", (req, res) => {
  const game = requireActiveGame(res);
  if (!game) return;
  const preset = String(req.body?.preset || "full10");
  const current = getCupMap(game.id);
  const reracked = rerackPresetToMap(current, preset);
  const newMap = { sideA: reracked.sideA, sideB: reracked.sideB };

  db.transaction(() => {
    setCupMap(game.id, newMap);
    insertEvent(game.id, "rerack", { preset, prevMap: current, newMap });
  })();

  broadcastSnapshot();
  res.json({ ok: true, preset });
});

app.post("/api/game/undo", (_req, res) => {
  const game = requireActiveGame(res);
  if (!game) return;
  const target = db.prepare(`
      SELECT *
      FROM game_events
      WHERE game_id = ? AND event_type IN (${REVERSIBLE_EVENTS.map(() => "?").join(",")}) AND is_undone = 0
      ORDER BY id DESC
      LIMIT 1
    `).get(game.id, ...REVERSIBLE_EVENTS);

  if (!target) return jsonError(res, 400, "Nothing to undo.");
  const data = parseJSON(target.event_data, {});

  db.transaction(() => {
    if (target.event_type === "cup_toggle") {
      updateSingleCup(game.id, data.side, Number(data.slot), !!data.from);
    } else if (target.event_type === "turn_change") {
      db.prepare("UPDATE games SET turn_side = ? WHERE id = ?").run(data.from, game.id);
    } else if (target.event_type === "rerack" || target.event_type === "vision_apply") {
      if (validateCupMap(data.prevMap?.sideA) && validateCupMap(data.prevMap?.sideB)) {
        setCupMap(game.id, data.prevMap);
      }
    }
    db.prepare("UPDATE game_events SET is_undone = 1 WHERE id = ?").run(target.id);
    insertEvent(game.id, "undo", { targetEventId: target.id, targetEventType: target.event_type });
  })();

  broadcastSnapshot();
  res.json({ ok: true, undoneEventType: target.event_type });
});

app.post("/api/vision/map", (req, res) => {
  const game = requireActiveGame(res);
  if (!game) return;
  const sideA = req.body?.sideA;
  const sideB = req.body?.sideB;
  const confidence = req.body?.confidence ?? null;
  if (!validateCupMap(sideA) || !validateCupMap(sideB)) {
    return jsonError(res, 400, "sideA and sideB must be boolean[10].");
  }
  const current = getCupMap(game.id);
  const changed = JSON.stringify(current.sideA) !== JSON.stringify(sideA) || JSON.stringify(current.sideB) !== JSON.stringify(sideB);
  visionAgent.lastMapAt = nowIso();
  visionAgent.lastMapChanged = changed;
  visionAgent.lastConfidence = typeof confidence === "number" ? confidence : null;
  if (!changed) {
    return res.json({ ok: true, changed: false, message: "No cup-state difference detected." });
  }

  const map = { sideA, sideB };
  const id = db.prepare(`
      INSERT INTO vision_suggestions(game_id, map_data, confidence, status, created_at)
      VALUES (?, ?, ?, 'pending', ?)
    `).run(game.id, JSON.stringify(map), confidence, nowIso()).lastInsertRowid;

  broadcastSnapshot();
  res.status(201).json({ ok: true, changed: true, suggestionId: id });
});

app.post("/api/vision/heartbeat", (req, res) => {
  visionAgent.agentId = String(req.body?.agentId || "vision-agent");
  visionAgent.cameraIndex = Number.isInteger(req.body?.cameraIndex) ? req.body.cameraIndex : visionAgent.cameraIndex;
  visionAgent.calibrationPath = req.body?.calibrationPath ? String(req.body.calibrationPath) : visionAgent.calibrationPath;
  visionAgent.fps = typeof req.body?.fps === "number" ? req.body.fps : visionAgent.fps;
  visionAgent.statusMessage = req.body?.statusMessage ? String(req.body.statusMessage) : visionAgent.statusMessage;
  visionAgent.lastHeartbeatAt = nowIso();
  broadcastSnapshot();
  res.json({ ok: true, status: getVisionStatus() });
});

app.post("/api/vision/test-suggestion", (req, res) => {
  const game = requireActiveGame(res);
  if (!game) return;
  const side = req.body?.side === "B" ? "B" : "A";
  const slot = Number.isInteger(req.body?.slot) && req.body.slot >= 0 && req.body.slot < CUP_COUNT ? req.body.slot : 0;
  const current = getCupMap(game.id);
  const next = {
    sideA: current.sideA.slice(),
    sideB: current.sideB.slice()
  };
  if (side === "A") {
    next.sideA[slot] = !next.sideA[slot];
  } else {
    next.sideB[slot] = !next.sideB[slot];
  }

  const id = db.prepare(`
      INSERT INTO vision_suggestions(game_id, map_data, confidence, status, created_at)
      VALUES (?, ?, ?, 'pending', ?)
    `).run(game.id, JSON.stringify(next), 0.99, nowIso()).lastInsertRowid;
  visionAgent.lastMapAt = nowIso();
  visionAgent.lastMapChanged = true;
  visionAgent.lastConfidence = 0.99;
  broadcastSnapshot();
  res.status(201).json({ ok: true, suggestionId: id });
});

app.post("/api/vision/suggestions/:id/confirm", (req, res) => {
  const game = requireActiveGame(res);
  if (!game) return;
  const suggestionId = Number(req.params.id);
  const suggestion = db.prepare(`
      SELECT *
      FROM vision_suggestions
      WHERE id = ? AND game_id = ? AND status = 'pending'
    `).get(suggestionId, game.id);
  if (!suggestion) return jsonError(res, 404, "Pending suggestion not found.");
  const nextMap = parseJSON(suggestion.map_data, null);
  if (!nextMap || !validateCupMap(nextMap.sideA) || !validateCupMap(nextMap.sideB)) {
    return jsonError(res, 400, "Suggestion map is invalid.");
  }
  const prevMap = getCupMap(game.id);

  db.transaction(() => {
    setCupMap(game.id, nextMap);
    db.prepare(`
      UPDATE vision_suggestions
      SET status = 'applied', resolved_at = ?
      WHERE id = ?
    `).run(nowIso(), suggestionId);
    insertEvent(game.id, "vision_apply", {
      suggestionId,
      prevMap,
      newMap: nextMap,
      confidence: suggestion.confidence
    });
  })();
  broadcastSnapshot();
  res.json({ ok: true });
});

app.post("/api/vision/suggestions/:id/reject", (req, res) => {
  const game = requireActiveGame(res);
  if (!game) return;
  const suggestionId = Number(req.params.id);
  const changed = db.prepare(`
      UPDATE vision_suggestions
      SET status = 'rejected', resolved_at = ?
      WHERE id = ? AND game_id = ? AND status = 'pending'
    `).run(nowIso(), suggestionId, game.id).changes;
  if (!changed) return jsonError(res, 404, "Pending suggestion not found.");
  broadcastSnapshot();
  res.json({ ok: true });
});

wss.on("connection", (ws) => {
  ws.send(JSON.stringify({ type: "snapshot", payload: getSnapshot() }));
});

server.listen(PORT, () => {
  // eslint-disable-next-line no-console
  console.log(`Beer Pong TV Scoreboard running at http://localhost:${PORT}`);
});
