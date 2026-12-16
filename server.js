
const http = require("http");
const WebSocket = require("ws");

const PORT = process.env.PORT || 10000;
const MAX_PLAYERS = 6;
const MAX_PUBLIC_LOBBIES = 50;
const rooms = new Map();
const browsers = new Set();

const server = http.createServer((req, res) => {
  if (req.url === "/healthz") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({
      ok: true,
      service: "tornado-hunter-multiplayer",
      rooms: rooms.size,
      publicLobbies: publicLobbyList().length
    }));
  }
  res.writeHead(200, { "content-type": "text/plain" });
  res.end("Tornado Hunter multiplayer server is running.");
});

const wss = new WebSocket.Server({ server, maxPayload: 64 * 1024 });

function send(ws, data) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    if (data && data.type === "game-event" && ws.bufferedAmount > 256 * 1024) return;
    try { ws.send(JSON.stringify(data)); } catch (_) {}
  }
}

function cleanText(value, fallback, max) {
  return String(value || fallback)
    .replace(/[<>\u0000-\u001f]/g, "")
    .trim()
    .slice(0, max) || fallback;
}

function broadcast(room, data, except = null) {
  for (const client of room.clients) {
    if (client !== except) send(client, data);
  }
}

function publicLobbyList() {
  return [...rooms.entries()]
    .filter(([, room]) => room.isPublic)
    .map(([code, room]) => ({
      code,
      title: room.title,
      hostName: room.hostName || "Storm Chaser",
      players: room.players.size,
      maxPlayers: MAX_PLAYERS,
      locked: !!room.locked,
      started: !!room.started,
      status: room.started ? "started" : room.locked ? "locked" : room.players.size >= MAX_PLAYERS ? "full" : "open",
      createdAt: room.createdAt
    }))
    .sort((a, b) => b.players - a.players || a.createdAt - b.createdAt)
    .slice(0, MAX_PUBLIC_LOBBIES);
}

function broadcastLobbyList() {
  const message = { type: "lobby-list", lobbies: publicLobbyList() };
  for (const client of browsers) send(client, message);
}

function closeRoom(code, reason = "The host left the lobby.") {
  const room = rooms.get(code);
  if (!room) return;
  for (const client of room.clients) {
    send(client, { type: "room-closed", message: reason });
    try { client.close(1000, reason); } catch (_) {}
  }
  rooms.delete(code);
  broadcastLobbyList();
}

wss.on("connection", (ws) => {
  ws.roomCode = null;
  ws.playerId = null;
  ws.isBrowser = false;

  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return send(ws, { type: "error", message: "Invalid message format." });
    }

    if (!msg || typeof msg !== "object" || Array.isArray(msg)) return;

    if (msg.type === "list-lobbies") {
      if (ws.roomCode) {
        return send(ws, { type: "error", message: "This connection is already in a game room." });
      }
      ws.isBrowser = true;
      browsers.add(ws);
      send(ws, { type: "lobby-list", lobbies: publicLobbyList() });
      return;
    }

    if (ws.isBrowser && !ws.roomCode) {
      if (msg.type === "refresh-lobbies") {
        send(ws, { type: "lobby-list", lobbies: publicLobbyList() });
      }
      return;
    }

    if (msg.type === "join") {
      const code = String(msg.room || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
      const playerId = String(msg.playerId || "").slice(0, 40);
      const playerName = cleanText(msg.name, "Player", 20);
      const wantsCreate = msg.create === true;
      const legacyCreate = msg.create === undefined;

      if (!code || !playerId) {
        return send(ws, { type: "error", message: "Room code and player ID are required." });
      }
      if (ws.roomCode) {
        return send(ws, { type: "error", message: "This connection already joined a lobby." });
      }

      let room = rooms.get(code);

      if (!room && !wantsCreate && !legacyCreate) {
        return send(ws, { type: "error", message: "Lobby not found. Refresh the public list or check the room code." });
      }
      if (room && wantsCreate) {
        return send(ws, { type: "error", message: "That room code is already in use. Create a new lobby." });
      }

      if (!room) {
        room = {
          clients: new Set(),
          players: new Map(),
          vehicle: null,
          hostPlayerId: playerId,
          hostName: playerName,
          title: cleanText(msg.lobbyTitle, "STORM SQUAD", 24),
          isPublic: msg.isPublic !== false,
          locked: false,
          started: false,
          createdAt: Date.now()
        };
        rooms.set(code, room);
      }

      if (room.locked) {
        return send(ws, { type: "error", message: "This lobby is locked. Ask the host to unlock it." });
      }
      if (room.started) {
        return send(ws, { type: "error", message: "This lobby is already in a storm. Join the next lobby." });
      }
      if (room.players.size >= MAX_PLAYERS) {
        return send(ws, { type: "error", message: "This lobby is full (maximum 6 players)." });
      }
      if (room.players.has(playerId)) {
        return send(ws, { type: "error", message: "That player is already connected to this lobby." });
      }

      ws.roomCode = code;
      ws.playerId = playerId;
      ws.playerName = playerName;
      room.clients.add(ws);
      room.players.set(playerId, { id: playerId, name: playerName });

      send(ws, {
        type: "joined",
        room: code,
        players: [...room.players.values()],
        vehicle: room.vehicle,
        lobby: {
          title: room.title,
          isPublic: room.isPublic,
          locked: room.locked,
          started: room.started,
          hostName: room.hostName,
          maxPlayers: MAX_PLAYERS
        }
      });

      broadcast(room, {
        type: "player-joined",
        player: { id: playerId, name: playerName }
      }, ws);

      broadcastLobbyList();
      return;
    }

    const room = ws.roomCode && rooms.get(ws.roomCode);
    if (!room) return send(ws, { type: "error", message: "Join a lobby first." });

    if (msg.type === "lobby-settings") {
      if (ws.playerId !== room.hostPlayerId) {
        return send(ws, {
          type: "lobby-settings-error",
          message: "Only the lobby host can change lobby settings."
        });
      }

      if (typeof msg.isPublic === "boolean") room.isPublic = msg.isPublic;
      if (typeof msg.locked === "boolean") room.locked = msg.locked;
      if (typeof msg.title === "string") {
        room.title = cleanText(msg.title, room.title, 24);
      }

      const changed = {
        type: "lobby-settings-changed",
        title: room.title,
        isPublic: room.isPublic,
        locked: room.locked
      };

      send(ws, { ...changed, type: "lobby-settings-updated" });
      broadcast(room, changed, ws);
      broadcastLobbyList();
      return;
    }

    if (msg.type === "player-state") {
      broadcast(room, {
        type: "player-state",
        playerId: ws.playerId,
        state: msg.state
      }, ws);
    } else if (msg.type === "vehicle-state") {
      if (ws.playerId !== room.hostPlayerId) {
        return send(ws, {
          type: "error",
          message: "Only the host can control the shared vehicle state."
        });
      }
      room.vehicle = msg.state;
      broadcast(room, {
        type: "vehicle-state",
        playerId: ws.playerId,
        state: msg.state
      }, ws);
    } else if (msg.type === "game-event") {
      const payload = msg.event && msg.event.payload;
      if (payload && payload.type === "start" && ws.playerId === room.hostPlayerId) {
        room.started = true;
        broadcastLobbyList();
      }
      broadcast(room, {
        type: "game-event",
        playerId: ws.playerId,
        event: msg.event
      }, ws);
    }
  });

  ws.on("close", () => {
    browsers.delete(ws);
    const code = ws.roomCode;
    const room = code && rooms.get(code);
    if (!room) return;

    room.clients.delete(ws);
    room.players.delete(ws.playerId);

    if (ws.playerId === room.hostPlayerId) {
      closeRoom(code, "The host left the lobby.");
      return;
    }

    broadcast(room, { type: "player-left", playerId: ws.playerId });

    if (room.clients.size === 0) rooms.delete(code);
    broadcastLobbyList();
  });

  ws.on("error", () => {
    // Connection close handling above removes the player and refreshes the directory.
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Tornado Hunter multiplayer server listening on ${PORT}`);
});

