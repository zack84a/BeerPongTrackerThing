const els = {
  connDot: document.getElementById("conn-dot"),
  connText: document.getElementById("conn-text"),
  startGame: document.getElementById("start-game"),
  endGame: document.getElementById("end-game"),
  undo: document.getElementById("undo-event"),
  rerackPreset: document.getElementById("rerack-preset"),
  rerackBtn: document.getElementById("rerack-btn"),
  gameSummary: document.getElementById("game-summary"),
  turnA: document.getElementById("turn-a"),
  turnB: document.getElementById("turn-b"),
  labelA: document.getElementById("label-a"),
  labelB: document.getElementById("label-b"),
  cupA: document.getElementById("cup-grid-a"),
  cupB: document.getElementById("cup-grid-b"),
  queueTeam: document.getElementById("queue-team"),
  queueAdd: document.getElementById("queue-add"),
  queueList: document.getElementById("queue-list"),
  suggestions: document.getElementById("suggestions"),
  newPlayerName: document.getElementById("new-player-name"),
  newPlayerBtn: document.getElementById("new-player-btn"),
  newTeamName: document.getElementById("new-team-name"),
  newTeamBtn: document.getElementById("new-team-btn"),
  assignTeam: document.getElementById("assign-team"),
  assignPlayers: document.getElementById("assign-players"),
  assignSave: document.getElementById("assign-save"),
  visionAgentId: document.getElementById("vision-agent-id"),
  visionOnline: document.getElementById("vision-online"),
  visionCamera: document.getElementById("vision-camera"),
  visionFps: document.getElementById("vision-fps"),
  visionHeartbeat: document.getElementById("vision-heartbeat"),
  visionLastMap: document.getElementById("vision-last-map"),
  visionCalibration: document.getElementById("vision-calibration"),
  visionMessage: document.getElementById("vision-message"),
  visionRefresh: document.getElementById("vision-refresh"),
  visionTestSuggestion: document.getElementById("vision-test-suggestion")
};

let appState = null;

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...options
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed: ${res.status}`);
  }
  return data;
}

function setConnection(connected) {
  els.connDot.classList.toggle("connected", connected);
  els.connDot.classList.toggle("disconnected", !connected);
  els.connText.textContent = connected ? "Live" : "Offline";
}

function teamOptionsHtml(teams) {
  const options = ['<option value="">Select team</option>'];
  teams.forEach((team) => options.push(`<option value="${team.id}">${team.name}</option>`));
  return options.join("");
}

function renderQueue() {
  const queue = appState.queue || [];
  els.queueList.innerHTML = "";
  queue.forEach((q) => {
    const li = document.createElement("li");
    li.innerHTML = `<span>${q.position}. ${q.team_name}</span>`;
    const btn = document.createElement("button");
    btn.textContent = "Remove";
    btn.className = "btn-danger";
    btn.onclick = async () => {
      await api(`/api/queue/${q.id}`, { method: "DELETE" });
    };
    li.appendChild(btn);
    els.queueList.appendChild(li);
  });
  if (!queue.length) {
    const li = document.createElement("li");
    li.textContent = "Queue is empty";
    els.queueList.appendChild(li);
  }
}

function buildCupGrid(container, side, cups, sideClass) {
  container.innerHTML = "";
  cups.forEach((present, index) => {
    const btn = document.createElement("button");
    btn.className = `cup-toggle ${present ? `present-${sideClass}` : "removed"}`;
    btn.textContent = `${index + 1}`;
    btn.onclick = async () => {
      await api("/api/game/cup-toggle", {
        method: "POST",
        body: JSON.stringify({ side, slot: index })
      });
    };
    container.appendChild(btn);
  });
}

function renderGame() {
  const game = appState.activeGame;
  const hasGame = !!game;
  els.startGame.disabled = hasGame;
  els.endGame.disabled = !hasGame;
  els.undo.disabled = !hasGame;
  els.rerackBtn.disabled = !hasGame;
  els.turnA.disabled = !hasGame;
  els.turnB.disabled = !hasGame;
  els.cupA.innerHTML = "";
  els.cupB.innerHTML = "";

  if (!hasGame) {
    els.gameSummary.textContent = "No active game";
    els.labelA.textContent = "Team A";
    els.labelB.textContent = "Team B";
    return;
  }

  els.labelA.textContent = game.teamA.name;
  els.labelB.textContent = game.teamB.name;
  els.gameSummary.textContent = `${game.teamA.name} (${game.score.sideA}) vs ${game.teamB.name} (${game.score.sideB})`;
  els.turnA.classList.toggle("btn-accent", game.turnSide === "A");
  els.turnB.classList.toggle("btn-accent", game.turnSide === "B");

  buildCupGrid(els.cupA, "A", game.cups.sideA, "a");
  buildCupGrid(els.cupB, "B", game.cups.sideB, "b");
}

function renderSuggestions() {
  els.suggestions.innerHTML = "";
  const items = appState.activeGame?.pendingSuggestions || [];
  items.forEach((s) => {
    const li = document.createElement("li");
    const confidence = typeof s.confidence === "number" ? ` (${Math.round(s.confidence * 100)}%)` : "";
    const left = document.createElement("span");
    left.textContent = `Suggestion #${s.id}${confidence}`;
    const actions = document.createElement("div");
    actions.className = "mini-actions";
    const confirm = document.createElement("button");
    confirm.textContent = "Confirm";
    confirm.className = "btn-good";
    confirm.onclick = async () => {
      await api(`/api/vision/suggestions/${s.id}/confirm`, { method: "POST" });
    };
    const reject = document.createElement("button");
    reject.textContent = "Reject";
    reject.className = "btn-danger";
    reject.onclick = async () => {
      await api(`/api/vision/suggestions/${s.id}/reject`, { method: "POST" });
    };
    actions.append(confirm, reject);
    li.append(left, actions);
    els.suggestions.appendChild(li);
  });
  if (!items.length) {
    const li = document.createElement("li");
    li.textContent = "No pending suggestions";
    els.suggestions.appendChild(li);
  }
}

function renderVisionStatus(vision) {
  const v = vision || {};
  els.visionAgentId.textContent = v.agentId || "not connected";
  els.visionOnline.textContent = v.online ? "online" : "offline";
  els.visionCamera.textContent = Number.isInteger(v.cameraIndex) ? String(v.cameraIndex) : "-";
  els.visionFps.textContent = typeof v.fps === "number" ? v.fps.toFixed(1) : "-";
  els.visionHeartbeat.textContent = v.lastHeartbeatAt ? `${new Date(v.lastHeartbeatAt).toLocaleTimeString()} (${v.staleSeconds || 0}s ago)` : "never";
  els.visionLastMap.textContent = v.lastMapAt ? `${new Date(v.lastMapAt).toLocaleTimeString()} (${v.lastMapChanged ? "changed" : "same"})` : "none";
  els.visionCalibration.textContent = v.calibrationPath || "-";
  els.visionMessage.textContent = v.statusMessage || "-";
  els.visionTestSuggestion.disabled = !appState?.activeGame;
}

function renderState(state) {
  const selectedQueueTeam = els.queueTeam.value;
  const selectedAssignTeam = els.assignTeam.value;
  appState = state;
  els.queueTeam.innerHTML = teamOptionsHtml(state.teams);
  els.assignTeam.innerHTML = teamOptionsHtml(state.teams);
  els.assignPlayers.innerHTML = state.players.map((p) => `<option value="${p.id}">${p.name}</option>`).join("");
  if (selectedQueueTeam) els.queueTeam.value = selectedQueueTeam;
  if (selectedAssignTeam) els.assignTeam.value = selectedAssignTeam;
  renderQueue();
  renderGame();
  renderSuggestions();
  renderVisionStatus(state.vision);
  syncAssignmentSelection();
}

function chooseWinner(game) {
  const a = game.teamA.name;
  const b = game.teamB.name;
  const selected = window.prompt(`Winner? Type A for ${a} or B for ${b}`, "A");
  if (!selected) return null;
  const side = selected.trim().toUpperCase();
  return side === "A" || side === "B" ? side : null;
}

function connect() {
  const protocol = window.location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(`${protocol}://${window.location.host}`);
  ws.addEventListener("open", () => setConnection(true));
  ws.addEventListener("close", () => {
    setConnection(false);
    setTimeout(connect, 1500);
  });
  ws.addEventListener("message", (msg) => {
    const parsed = JSON.parse(msg.data);
    if (parsed.type === "snapshot") {
      renderState(parsed.payload);
    }
  });
}

function syncAssignmentSelection() {
  const teamId = Number(els.assignTeam.value);
  if (!teamId || !appState) return;
  const team = appState.teams.find((t) => t.id === teamId);
  const selectedIds = new Set((team?.players || []).map((p) => p.id));
  [...els.assignPlayers.options].forEach((opt) => {
    opt.selected = selectedIds.has(Number(opt.value));
  });
}

els.queueAdd.onclick = async () => {
  const teamId = Number(els.queueTeam.value);
  if (!teamId) return;
  await api("/api/queue", { method: "POST", body: JSON.stringify({ teamId }) });
};

els.startGame.onclick = async () => {
  await api("/api/game/start", { method: "POST" });
};

els.endGame.onclick = async () => {
  if (!appState.activeGame) return;
  const winnerSide = chooseWinner(appState.activeGame);
  if (!winnerSide) return;
  await api("/api/game/end", { method: "POST", body: JSON.stringify({ winnerSide }) });
};

els.undo.onclick = async () => {
  await api("/api/game/undo", { method: "POST" });
};

els.rerackBtn.onclick = async () => {
  await api("/api/game/rerack", {
    method: "POST",
    body: JSON.stringify({ preset: els.rerackPreset.value })
  });
};

els.turnA.onclick = async () => {
  await api("/api/game/turn", { method: "POST", body: JSON.stringify({ side: "A" }) });
};

els.turnB.onclick = async () => {
  await api("/api/game/turn", { method: "POST", body: JSON.stringify({ side: "B" }) });
};

els.newPlayerBtn.onclick = async () => {
  const name = els.newPlayerName.value.trim();
  if (!name) return;
  await api("/api/players", { method: "POST", body: JSON.stringify({ name }) });
  els.newPlayerName.value = "";
};

els.newTeamBtn.onclick = async () => {
  const name = els.newTeamName.value.trim();
  if (!name) return;
  await api("/api/teams", { method: "POST", body: JSON.stringify({ name, playerIds: [] }) });
  els.newTeamName.value = "";
};

els.assignTeam.onchange = () => syncAssignmentSelection();

els.assignSave.onclick = async () => {
  const teamId = Number(els.assignTeam.value);
  if (!teamId) return;
  const playerIds = [...els.assignPlayers.selectedOptions].map((o) => Number(o.value));
  await api(`/api/teams/${teamId}/players`, {
    method: "PUT",
    body: JSON.stringify({ playerIds })
  });
};

els.visionRefresh.onclick = async () => {
  const status = await api("/api/vision/status");
  renderVisionStatus(status);
};

els.visionTestSuggestion.onclick = async () => {
  await api("/api/vision/test-suggestion", { method: "POST", body: JSON.stringify({ side: "A", slot: 0 }) });
};

window.addEventListener("unhandledrejection", (event) => {
  // Keep UI simple while still surfacing API errors.
  window.alert(event.reason?.message || "Request failed.");
});

connect();
