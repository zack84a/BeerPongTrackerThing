const cupLayout = [
  { x: 50, y: 10 },
  { x: 42, y: 24 },
  { x: 58, y: 24 },
  { x: 34, y: 38 },
  { x: 50, y: 38 },
  { x: 66, y: 38 },
  { x: 26, y: 52 },
  { x: 42, y: 52 },
  { x: 58, y: 52 },
  { x: 74, y: 52 }
];

const els = {
  connDot: document.getElementById("conn-dot"),
  connText: document.getElementById("conn-text"),
  emptyState: document.getElementById("empty-state"),
  gameArea: document.getElementById("game-area"),
  teamAName: document.getElementById("team-a-name"),
  teamBName: document.getElementById("team-b-name"),
  scoreA: document.getElementById("score-a"),
  scoreB: document.getElementById("score-b"),
  turn: document.getElementById("turn-indicator"),
  cupsA: document.getElementById("cups-side-a"),
  cupsB: document.getElementById("cups-side-b"),
  eventFeed: document.getElementById("event-feed"),
  onDeck: document.getElementById("on-deck")
};

function describeEvent(event) {
  const d = event.data || {};
  if (event.eventType === "cup_toggle") {
    return `${d.side} cup ${Number(d.slot) + 1} ${d.to ? "restored" : "removed"}`;
  }
  if (event.eventType === "turn_change") return `Turn switched to ${d.to}`;
  if (event.eventType === "rerack") return `Re-rack applied: ${d.preset}`;
  if (event.eventType === "vision_apply") return "Vision suggestion confirmed";
  if (event.eventType === "undo") return `Undo: reverted ${d.targetEventType}`;
  if (event.eventType === "game_start") return "Game started";
  if (event.eventType === "game_end") return "Game ended";
  return event.eventType;
}

function renderCups(container, presentArray, sideClass) {
  container.innerHTML = "";
  cupLayout.forEach((pos, index) => {
    const cup = document.createElement("div");
    cup.className = `cup ${presentArray[index] ? `present-${sideClass}` : "removed"}`;
    cup.style.left = `${pos.x}%`;
    cup.style.top = `${pos.y}%`;
    cup.style.transform = "translate(-50%, -50%)";
    container.appendChild(cup);
  });
}

function renderSnapshot(state) {
  const game = state.activeGame;
  if (!game) {
    els.emptyState.classList.remove("hidden");
    els.gameArea.classList.add("hidden");
    return;
  }
  els.emptyState.classList.add("hidden");
  els.gameArea.classList.remove("hidden");

  els.teamAName.textContent = game.teamA.name;
  els.teamBName.textContent = game.teamB.name;
  els.scoreA.textContent = String(game.score.sideA);
  els.scoreB.textContent = String(game.score.sideB);
  els.turn.textContent = game.turnSide === "A" ? game.teamA.name : game.teamB.name;

  renderCups(els.cupsA, game.cups.sideA, "a");
  renderCups(els.cupsB, game.cups.sideB, "b");

  els.eventFeed.innerHTML = "";
  const latest = [...game.events].slice(-10).reverse();
  latest.forEach((event) => {
    const li = document.createElement("li");
    li.textContent = describeEvent(event);
    els.eventFeed.appendChild(li);
  });
  if (!latest.length) {
    const li = document.createElement("li");
    li.textContent = "No events yet";
    els.eventFeed.appendChild(li);
  }

  els.onDeck.innerHTML = "";
  state.onDeck.forEach((entry) => {
    const li = document.createElement("li");
    li.textContent = `${entry.position}. ${entry.team_name}`;
    els.onDeck.appendChild(li);
  });
  if (!state.onDeck.length) {
    const li = document.createElement("li");
    li.textContent = "No teams on deck";
    els.onDeck.appendChild(li);
  }
}

function setConnection(connected) {
  els.connDot.classList.toggle("connected", connected);
  els.connDot.classList.toggle("disconnected", !connected);
  els.connText.textContent = connected ? "Live" : "Offline";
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
      renderSnapshot(parsed.payload);
    }
  });
}

connect();
