/**
 * Flag Duel 3D — minimal online server
 * Protocol matches the browser client (join_queue, create_room, answer, ...).
 * Free deploy: Render / Railway. Sleeps on free tiers after idle.
 */
const http = require("http");
const { WebSocketServer } = require("ws");
const crypto = require("crypto");

const PORT = process.env.PORT || 3001;
const MAX_WINS = 3;
const ROUND_GAP_MS = 2200;
const MATCH_START_GAP_MS = 1600;

// Compact ISO-ish country list (codes only — names live on the client)
const CODES = [
  "br","ar","cl","co","pe","uy","py","bo","ec","ve","us","ca","mx","gt","hn","sv","ni","cr","pa",
  "cu","ht","do","jm","fr","de","it","es","pt","gb","se","no","nl","be","ch","pl","gr","ie","at",
  "dk","fi","ru","ua","cz","sk","hu","ro","bg","hr","rs","si","ba","md","is","lu","lv","lt","ee",
  "mc","cn","jp","kr","kp","in","id","th","vn","ph","my","sg","tr","sa","il","ae","iq","ir","eg",
  "za","ng","ke","ma","dz","tn","et","gh","ci","sn","cm","ml","gn","td","au","nz","pk","bd"
];

const players = new Map(); // ws -> { id, roomId, queue, name, lastChat }
const rooms = new Map();   // code -> room
const queue = [];          // player ids waiting
const CHAT_MAX_LEN = 120;
const CHAT_COOLDOWN_MS = 800;

function broadcastAll(msg, exceptWs) {
  const raw = JSON.stringify(msg);
  for (const [ws] of players) {
    if (ws !== exceptWs && ws.readyState === 1) ws.send(raw);
  }
}
function sanitizeName(n) {
  return String(n || "")
    .replace(/[<>\n\r]/g, "")
    .trim()
    .slice(0, 16) || "Player";
}
function sanitizeChat(t) {
  return String(t || "")
    .replace(/[<>]/g, "")
    .replace(/[\n\r]+/g, " ")
    .trim()
    .slice(0, CHAT_MAX_LEN);
}

function uid() {
  return crypto.randomBytes(4).toString("hex");
}
function roomCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let s = "";
  for (let i = 0; i < 6; i++) s += alphabet[Math.floor(Math.random() * alphabet.length)];
  return s;
}
function send(ws, msg) {
  if (ws.readyState === 1) ws.send(JSON.stringify(msg));
}
function broadcast(room, msg) {
  for (const id of room.playerIds) {
    const p = [...players.entries()].find(([, v]) => v.id === id);
    if (p) send(p[0], msg);
  }
}
function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
function buildRound() {
  const flag = CODES[Math.floor(Math.random() * CODES.length)];
  const pool = shuffle(CODES.filter((c) => c !== flag)).slice(0, 3);
  const options = shuffle([flag, ...pool]);
  return { flag, options };
}

function getRoomByPlayer(playerId) {
  for (const room of rooms.values()) {
    if (room.playerIds.includes(playerId)) return room;
  }
  return null;
}

function leaveQueue(playerId) {
  const i = queue.indexOf(playerId);
  if (i >= 0) queue.splice(i, 1);
}

function destroyRoom(code, reasonLeftId) {
  const room = rooms.get(code);
  if (!room) return;
  clearTimeout(room.timer);
  rooms.delete(code);
  for (const id of room.playerIds) {
    const entry = [...players.entries()].find(([, v]) => v.id === id);
    if (!entry) continue;
    entry[1].roomId = null;
    if (id !== reasonLeftId) send(entry[0], { type: "opponent_left" });
  }
}

function startMatch(room) {
  room.state = "playing";
  room.round = 0;
  room.scores = {};
  for (const id of room.playerIds) room.scores[id] = 0;
  room.answered = {};
  broadcast(room, {
    type: "match_start",
    players: room.playerIds.map((id) => ({ id })),
  });
  clearTimeout(room.timer);
  room.timer = setTimeout(() => startRound(room), MATCH_START_GAP_MS);
}

function startRound(room) {
  if (!rooms.has(room.code) || room.state !== "playing") return;
  room.round += 1;
  const q = buildRound();
  room.flag = q.flag;
  room.options = q.options;
  room.answered = {};
  room.roundClosed = false;
  broadcast(room, {
    type: "round_start",
    round: room.round,
    flag: room.flag,
    options: room.options,
    scores: { ...room.scores },
  });
}

function endRound(room, winnerId) {
  if (room.roundClosed) return;
  room.roundClosed = true;
  broadcast(room, {
    type: "round_result",
    winnerId: winnerId || null,
    correct: room.flag,
    options: room.options,
    scores: { ...room.scores },
  });
  const done = Object.values(room.scores).some((s) => s >= MAX_WINS);
  clearTimeout(room.timer);
  if (done) {
    let winnerIdFinal = null;
    let best = -1;
    for (const [id, s] of Object.entries(room.scores)) {
      if (s > best) {
        best = s;
        winnerIdFinal = id;
      }
    }
    room.timer = setTimeout(() => {
      broadcast(room, {
        type: "match_end",
        winnerId: winnerIdFinal,
        scores: { ...room.scores },
      });
      // keep room briefly then clean
      setTimeout(() => destroyRoom(room.code, null), 500);
    }, ROUND_GAP_MS);
  } else {
    room.timer = setTimeout(() => startRound(room), ROUND_GAP_MS);
  }
}

function handleAnswer(ws, player, index) {
  const room = getRoomByPlayer(player.id);
  if (!room || room.state !== "playing" || room.roundClosed) return;
  if (room.answered[player.id]) return;
  const idx = Number(index);
  if (!Number.isInteger(idx) || idx < 0 || idx > 3) return;

  const chosen = room.options[idx];
  if (chosen !== room.flag) {
    room.answered[player.id] = "wrong";
    send(ws, { type: "answer_wrong", index: idx });
    return;
  }
  // first correct wins the round
  room.answered[player.id] = "correct";
  room.scores[player.id] = (room.scores[player.id] || 0) + 1;
  endRound(room, player.id);
}

function tryMatchQueue() {
  while (queue.length >= 2) {
    const a = queue.shift();
    const b = queue.shift();
    const pa = [...players.entries()].find(([, v]) => v.id === a);
    const pb = [...players.entries()].find(([, v]) => v.id === b);
    if (!pa || !pb) continue;
    const code = roomCode();
    const room = {
      code,
      playerIds: [a, b],
      state: "waiting",
      scores: {},
      timer: null,
    };
    rooms.set(code, room);
    pa[1].roomId = code;
    pb[1].roomId = code;
    startMatch(room);
  }
}

const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("Flag Duel 3D server OK\n");
});

const wss = new WebSocketServer({ server });

wss.on("connection", (ws) => {
  const id = uid();
  players.set(ws, { id, roomId: null, name: "Player-" + id.slice(0, 4), lastChat: 0 });
  send(ws, { type: "welcome", playerId: id });
  send(ws, {
    type: "chat_system",
    text: "Chat global on. " + players.size + " online.",
  });
  broadcastAll({ type: "chat_system", text: "Player joined · " + players.size + " online" }, ws);

  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    const player = players.get(ws);
    if (!player) return;

    switch (msg.type) {
      case "join_queue": {
        leaveQueue(player.id);
        if (!queue.includes(player.id)) queue.push(player.id);
        send(ws, { type: "queue_joined" });
        tryMatchQueue();
        break;
      }
      case "leave_queue": {
        leaveQueue(player.id);
        break;
      }
      case "create_room": {
        leaveQueue(player.id);
        const code = roomCode();
        const room = {
          code,
          playerIds: [player.id],
          state: "waiting",
          scores: {},
          timer: null,
        };
        rooms.set(code, room);
        player.roomId = code;
        send(ws, { type: "room_created", code });
        break;
      }
      case "join_room": {
        leaveQueue(player.id);
        const code = String(msg.code || "").toUpperCase();
        const room = rooms.get(code);
        if (!room) {
          send(ws, { type: "error", message: "room_not_found" });
          break;
        }
        if (room.playerIds.length >= 2) {
          send(ws, { type: "error", message: "room_full" });
          break;
        }
        if (room.playerIds.includes(player.id)) break;
        room.playerIds.push(player.id);
        player.roomId = code;
        startMatch(room);
        break;
      }
      case "answer": {
        handleAnswer(ws, player, msg.index);
        break;
      }
      case "set_name": {
        player.name = sanitizeName(msg.name);
        send(ws, { type: "name_ok", name: player.name });
        break;
      }
      case "chat": {
        const now = Date.now();
        if (now - (player.lastChat || 0) < CHAT_COOLDOWN_MS) {
          send(ws, { type: "chat_system", text: "Slow down a bit." });
          break;
        }
        const text = sanitizeChat(msg.text);
        if (!text) break;
        player.lastChat = now;
        broadcastAll({
          type: "chat",
          from: player.name || ("Player-" + player.id.slice(0, 4)),
          id: player.id,
          text,
          ts: now,
        });
        break;
      }
      case "leave_room": {
        const room = getRoomByPlayer(player.id);
        if (room) {
          destroyRoom(room.code, player.id);
        }
        player.roomId = null;
        break;
      }
      default:
        break;
    }
  });

  ws.on("close", () => {
    const player = players.get(ws);
    if (!player) return;
    leaveQueue(player.id);
    const room = getRoomByPlayer(player.id);
    if (room) destroyRoom(room.code, player.id);
    players.delete(ws);
    broadcastAll({ type: "chat_system", text: "Player left · " + players.size + " online" });
  });
});

server.listen(PORT, () => {
  console.log(`Flag Duel server on :${PORT}`);
});
