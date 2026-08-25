/**
 * Flag Duel 3D server — matchmaking + global chat + nick/password profiles
 * Free Render: disk is ephemeral; redeploy may wipe users.json
 */
const http = require("http");
const { WebSocketServer } = require("ws");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const PORT = process.env.PORT || 3001;
// GAMEPLAY 1 — vidas + timer (alinhado ao cliente SOLO)
const PLAYER_START_LIVES = 3;
const QUESTION_TIME_MS = 15_000;
const ROUND_GAP_MS = 2200;
const MATCH_START_GAP_MS = 1600;
// tolerância de rede: aceita answer um pouco depois do deadline visual
const ANSWER_GRACE_MS = 400;
const DATA_FILE = path.join(__dirname, "users.json");
const CHAT_MAX_LEN = 120;
const CHAT_COOLDOWN_MS = 800;
const AVATAR_MAX = 40_000; // ~40KB base64

const CODES = [
  "br","ar","cl","co","pe","uy","py","bo","ec","ve","us","ca","mx","gt","hn","sv","ni","cr","pa",
  "cu","ht","do","jm","fr","de","it","es","pt","gb","se","no","nl","be","ch","pl","gr","ie","at",
  "dk","fi","ru","ua","cz","sk","hu","ro","bg","hr","rs","si","ba","md","is","lu","lv","lt","ee",
  "mc","cn","jp","kr","kp","in","id","th","vn","ph","my","sg","tr","sa","il","ae","iq","ir","eg",
  "za","ng","ke","ma","dz","tn","et","gh","ci","sn","cm","ml","gn","td","au","nz","pk","bd"
];

const players = new Map(); // ws -> { id, roomId, name, lastChat, userId, nick }
const rooms = new Map();
const queue = [];
const sessions = new Map(); // token -> nick

let users = {}; // nickLower -> { nick, passHash, salt, avatar, progress, createdAt, lastLogin }

function loadUsers() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      users = JSON.parse(fs.readFileSync(DATA_FILE, "utf8")) || {};
    }
  } catch (e) {
    console.error("load users", e.message);
    users = {};
  }
}
function saveUsers() {
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(users, null, 0));
  } catch (e) {
    console.error("save users", e.message);
  }
}
loadUsers();

function uid() {
  return crypto.randomBytes(4).toString("hex");
}
function roomCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let s = "";
  for (let i = 0; i < 6; i++) s += alphabet[Math.floor(Math.random() * alphabet.length)];
  return s;
}
function hashPass(password, salt) {
  return crypto.scryptSync(String(password), salt, 32).toString("hex");
}
function makeToken() {
  return crypto.randomBytes(24).toString("hex");
}
function sanitizeNick(n) {
  return String(n || "")
    .replace(/[<>\n\r]/g, "")
    .trim()
    .slice(0, 16);
}
function sanitizeChat(t) {
  return String(t || "")
    .replace(/[<>]/g, "")
    .replace(/[\n\r]+/g, " ")
    .trim()
    .slice(0, CHAT_MAX_LEN);
}
function publicProfile(u) {
  if (!u) return null;
  return {
    nick: u.nick,
    avatar: u.avatar || "",
    wins: (u.progress && u.progress.wins) || 0,
    level: (u.progress && u.progress.level) || 1,
    bestStreak: (u.progress && u.progress.bestStreak) || 0,
    xp: (u.progress && u.progress.xp) || 0,
  };
}
function send(ws, msg) {
  if (ws.readyState === 1) ws.send(JSON.stringify(msg));
}
function broadcastAll(msg, exceptWs) {
  const raw = JSON.stringify(msg);
  for (const [ws] of players) {
    if (ws !== exceptWs && ws.readyState === 1) ws.send(raw);
  }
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
  return { flag, options: shuffle([flag, ...pool]) };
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
  room.lives = {};
  for (const id of room.playerIds) {
    room.scores[id] = 0;
    room.lives[id] = PLAYER_START_LIVES;
  }
  room.answered = {};
  room.roundClosed = false;
  room.deadline = 0;
  broadcast(room, {
    type: "match_start",
    players: room.playerIds.map((id) => {
      const p = [...players.values()].find((v) => v.id === id);
      return { id, nick: (p && p.name) || id.slice(0, 4) };
    }),
    lives: { ...room.lives },
    scores: { ...room.scores },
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
  room.deadline = Date.now() + QUESTION_TIME_MS;
  clearTimeout(room.timer);
  // timer autoritativo: ao estourar, penaliza quem não acertou
  room.timer = setTimeout(() => handleRoundTimeout(room), QUESTION_TIME_MS);
  broadcast(room, {
    type: "round_start",
    round: room.round,
    flag: room.flag,
    options: room.options,
    scores: { ...room.scores },
    lives: { ...room.lives },
    deadline: room.deadline,
  });
}
function loseLife(room, playerId) {
  if (typeof room.lives[playerId] !== "number") room.lives[playerId] = PLAYER_START_LIVES;
  room.lives[playerId] = Math.max(0, room.lives[playerId] - 1);
  return room.lives[playerId];
}
function anyPlayerOutOfLives(room) {
  return room.playerIds.some((id) => (room.lives[id] || 0) <= 0);
}
function pickMatchWinner(room) {
  // quem ainda tem vidas vence; se ambos 0 (timeout simultâneo), maior score; empate → null
  const alive = room.playerIds.filter((id) => (room.lives[id] || 0) > 0);
  if (alive.length === 1) return alive[0];
  if (alive.length === 0) {
    let best = -1;
    let winner = null;
    let tie = false;
    for (const id of room.playerIds) {
      const s = room.scores[id] || 0;
      if (s > best) {
        best = s;
        winner = id;
        tie = false;
      } else if (s === best) {
        tie = true;
      }
    }
    return tie ? null : winner;
  }
  // ambos vivos: não deveria chamar match_end; fallback por score
  let best = -1;
  let winner = null;
  for (const id of room.playerIds) {
    const s = room.scores[id] || 0;
    if (s > best) {
      best = s;
      winner = id;
    }
  }
  return winner;
}
function creditWin(winnerId) {
  if (!winnerId) return;
  const p = [...players.values()].find((v) => v.id === winnerId);
  if (p && p.nick) {
    const key = p.nick.toLowerCase();
    if (users[key]) {
      users[key].progress = users[key].progress || { xp: 0, level: 1, bestStreak: 0, wins: 0 };
      users[key].progress.wins = (users[key].progress.wins || 0) + 1;
      saveUsers();
    }
  }
}
function finishMatch(room, winnerIdFinal) {
  creditWin(winnerIdFinal);
  clearTimeout(room.timer);
  room.timer = setTimeout(() => {
    if (!rooms.has(room.code)) return;
    broadcast(room, {
      type: "match_end",
      winnerId: winnerIdFinal,
      scores: { ...room.scores },
      lives: { ...room.lives },
    });
    setTimeout(() => destroyRoom(room.code, null), 500);
  }, ROUND_GAP_MS);
}
function endRound(room, winnerId) {
  if (room.roundClosed) return;
  room.roundClosed = true;
  clearTimeout(room.timer);
  broadcast(room, {
    type: "round_result",
    winnerId: winnerId || null,
    correct: room.flag,
    options: room.options,
    scores: { ...room.scores },
    lives: { ...room.lives },
  });
  if (anyPlayerOutOfLives(room)) {
    finishMatch(room, pickMatchWinner(room));
  } else {
    room.timer = setTimeout(() => startRound(room), ROUND_GAP_MS);
  }
}
function handleRoundTimeout(room) {
  if (!rooms.has(room.code) || room.state !== "playing" || room.roundClosed) return;
  // quem NÃO acertou nesta rodada perde 1 vida (erro já descontou antes — não desconta de novo)
  for (const id of room.playerIds) {
    const status = room.answered[id];
    if (status === "correct") continue;
    if (status === "wrong") continue; // já perdeu vida no clique errado
    loseLife(room, id); // silêncio até o fim do tempo
  }
  endRound(room, null);
}
function handleAnswer(ws, player, index) {
  const room = getRoomByPlayer(player.id);
  if (!room || room.state !== "playing" || room.roundClosed) return;
  if (room.answered[player.id]) return;
  // margem de latência: rejeita só se passou bem do deadline
  if (room.deadline && Date.now() > room.deadline + ANSWER_GRACE_MS) return;
  const idx = Number(index);
  if (!Number.isInteger(idx) || idx < 0 || idx > 3) return;
  const chosen = room.options[idx];
  if (chosen !== room.flag) {
    room.answered[player.id] = "wrong";
    loseLife(room, player.id);
    send(ws, { type: "answer_wrong", index: idx, lives: { ...room.lives } });
    // se zerou vidas, encerra a rodada/partida (oponente vence)
    if ((room.lives[player.id] || 0) <= 0) {
      endRound(room, null); // match acaba em endRound via anyPlayerOutOfLives
    }
    return;
  }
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
    const room = { code, playerIds: [a, b], state: "waiting", scores: {}, timer: null };
    rooms.set(code, room);
    pa[1].roomId = code;
    pb[1].roomId = code;
    startMatch(room);
  }
}

function handleAuth(ws, player, msg) {
  if (msg.type === "register") {
    const nick = sanitizeNick(msg.nick);
    const pass = String(msg.password || "");
    if (nick.length < 3) return send(ws, { type: "auth_error", message: "nick_short" });
    if (pass.length < 4) return send(ws, { type: "auth_error", message: "pass_short" });
    const key = nick.toLowerCase();
    if (users[key]) return send(ws, { type: "auth_error", message: "nick_taken" });
    const salt = crypto.randomBytes(16).toString("hex");
    users[key] = {
      nick,
      passHash: hashPass(pass, salt),
      salt,
      avatar: "",
      progress: { xp: 0, level: 1, bestStreak: 0, wins: 0 },
      createdAt: Date.now(),
      lastLogin: Date.now(),
    };
    saveUsers();
    const token = makeToken();
    sessions.set(token, key);
    player.nick = nick;
    player.name = nick;
    player.userId = key;
    return send(ws, { type: "auth_ok", token, profile: publicProfile(users[key]) });
  }
  if (msg.type === "login") {
    const nick = sanitizeNick(msg.nick);
    const pass = String(msg.password || "");
    const key = nick.toLowerCase();
    const u = users[key];
    if (!u || u.passHash !== hashPass(pass, u.salt)) {
      return send(ws, { type: "auth_error", message: "bad_credentials" });
    }
    u.lastLogin = Date.now();
    saveUsers();
    const token = makeToken();
    sessions.set(token, key);
    player.nick = u.nick;
    player.name = u.nick;
    player.userId = key;
    return send(ws, { type: "auth_ok", token, profile: publicProfile(u) });
  }
  if (msg.type === "auth_token") {
    const key = sessions.get(String(msg.token || ""));
    if (!key || !users[key]) return send(ws, { type: "auth_error", message: "bad_token" });
    const u = users[key];
    player.nick = u.nick;
    player.name = u.nick;
    player.userId = key;
    return send(ws, { type: "auth_ok", token: msg.token, profile: publicProfile(u) });
  }
  if (msg.type === "save_progress") {
    if (!player.userId || !users[player.userId]) {
      return send(ws, { type: "auth_error", message: "not_logged" });
    }
    const p = msg.progress || {};
    const cur = users[player.userId].progress || { xp: 0, level: 1, bestStreak: 0, wins: 0 };
    // merge: take max for wins/streak/level, trust client xp cautiously
    users[player.userId].progress = {
      xp: Math.max(0, Math.floor(Number(p.xp) || cur.xp || 0)),
      level: Math.max(1, Math.floor(Number(p.level) || cur.level || 1)),
      bestStreak: Math.max(cur.bestStreak || 0, Math.floor(Number(p.bestStreak) || 0)),
      wins: Math.max(cur.wins || 0, Math.floor(Number(p.wins) || 0)),
    };
    saveUsers();
    return send(ws, { type: "progress_saved", profile: publicProfile(users[player.userId]) });
  }
  if (msg.type === "set_avatar") {
    if (!player.userId || !users[player.userId]) {
      return send(ws, { type: "auth_error", message: "not_logged" });
    }
    let av = String(msg.avatar || "");
    if (av.length > AVATAR_MAX) {
      return send(ws, { type: "auth_error", message: "avatar_big" });
    }
    // allow empty, data URL image, or emoji short string
    if (av.startsWith("data:image/") || av.length <= 8) {
      users[player.userId].avatar = av;
      saveUsers();
      return send(ws, { type: "profile_ok", profile: publicProfile(users[player.userId]) });
    }
    return send(ws, { type: "auth_error", message: "avatar_invalid" });
  }
  if (msg.type === "get_profile") {
    const nick = sanitizeNick(msg.nick || player.nick || "");
    const u = users[nick.toLowerCase()];
    if (!u) return send(ws, { type: "auth_error", message: "not_found" });
    return send(ws, { type: "profile", profile: publicProfile(u) });
  }
}

const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("Flag Duel 3D server OK\n");
});
const wss = new WebSocketServer({ server });

wss.on("connection", (ws) => {
  const id = uid();
  players.set(ws, { id, roomId: null, name: "Player-" + id.slice(0, 4), lastChat: 0, userId: null, nick: null });
  send(ws, { type: "welcome", playerId: id });
  send(ws, { type: "chat_system", text: "Chat global · " + players.size + " online" });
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

    // auth / profile
    if (
      msg.type === "register" ||
      msg.type === "login" ||
      msg.type === "auth_token" ||
      msg.type === "save_progress" ||
      msg.type === "set_avatar" ||
      msg.type === "get_profile"
    ) {
      return handleAuth(ws, player, msg);
    }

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
        const room = { code, playerIds: [player.id], state: "waiting", scores: {}, timer: null };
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
        // if logged in, keep account nick
        if (!player.userId) {
          player.name = sanitizeNick(msg.name) || player.name;
        }
        send(ws, { type: "name_ok", name: player.name });
        break;
      }
      case "chat": {
        if (!player.userId || !player.nick) {
          send(ws, { type: "chat_system", text: "Login required to chat." });
          break;
        }
        const now = Date.now();
        if (now - (player.lastChat || 0) < CHAT_COOLDOWN_MS) {
          send(ws, { type: "chat_system", text: "Slow down a bit." });
          break;
        }
        const text = sanitizeChat(msg.text);
        if (!text) break;
        player.lastChat = now;
        const from = (users[player.userId] && users[player.userId].nick) || player.nick;
        broadcastAll({
          type: "chat",
          from,
          id: player.id,
          text,
          ts: now,
        });
        break;
      }
      case "leave_room": {
        const room = getRoomByPlayer(player.id);
        if (room) destroyRoom(room.code, player.id);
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
  console.log("Flag Duel server on :" + PORT + " · users=" + Object.keys(users).length);
});
