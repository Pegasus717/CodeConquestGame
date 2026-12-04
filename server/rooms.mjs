import { randomBytes, randomUUID } from 'node:crypto';
import { Game } from '../src/engine/game.ts';

const ROOM_TTL_MS = 2 * 60 * 60 * 1000;
const HEARTBEAT_MS = 15000;

function makeRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = randomBytes(6);
  let out = '';
  for (let i = 0; i < 6; i++) out += chars[bytes[i] % chars.length];
  return out;
}

function makeToken() {
  return randomBytes(16).toString('hex');
}

function serializeSubmission(sub) {
  if (!sub) return null;
  const acts = {};
  if (sub.acts instanceof Map) {
    for (const [k, v] of sub.acts) acts[String(k)] = v;
  } else if (sub.acts && typeof sub.acts === 'object') {
    Object.assign(acts, sub.acts);
  }
  return {
    upgrade: typeof sub.upgrade === 'number' ? sub.upgrade : -1,
    spawn: typeof sub.spawn === 'number' ? sub.spawn : -1,
    acts,
  };
}

/**
 * Filter a replay into a Fog-of-War safe snapshot for player `seat`.
 * When `seat === null` or the match is finished (`game.gameOver()`), full replay data is returned.
 */
function buildPlayerSnapshot(room, seat) {
  const g = room.game;
  const fullReplay = g.replayData();
  const isOver = g.gameOver();
  const isSpec = seat === null || isOver;

  if (isSpec) {
    return {
      code: room.code,
      status: isOver ? 'finished' : room.status,
      seat,
      spectator: seat === null,
      turn: g.turn,
      maxTurns: g.cfg.max_turns,
      turnTimerSec: room.turnTimerSec,
      turnDeadlineMs: room.turnDeadlineMs,
      players: room.seats.map((s, idx) => ({
        index: idx,
        name: s.name,
        joined: Boolean(s.joined),
        connected: s.clients.size > 0,
        submitted: Boolean(room.submissions.has(idx)),
        locked: Boolean(room.locked.get(idx)),
        alive: g.pl[idx] ? !g.pl[idx].eliminated : false,
        bank: g.pl[idx]?.bank ?? 0,
      })),
      fullView: true,
      replay: fullReplay,
      memory: null,
      mySubmission: seat !== null ? serializeSubmission(room.submissions.get(seat)) : null,
      myLocked: seat !== null ? Boolean(room.locked.get(seat)) : false,
      result: isOver ? g.result() : null,
    };
  }

  // Strict per-player Fog of War projection
  const mem = room.memories[seat];
  const vis = g.visible(seat);
  const sensed = g.sensed(seat);
  const pl = g.pl[seat];
  const size = g.W * g.H;

  for (let i = 0; i < size; i++) {
    if (vis[i]) {
      mem.explored[i] = 1;
      mem.ore[i] = g.ore[i];
      mem.coins[i] = g.coins[i];
    }
  }

  // Only reveal hazards that are currently armed AND (sensed now or scanned earlier)
  const visibleHazards = [];
  for (let i = 0; i < size; i++) {
    if (g.hazard[i] && (sensed[i] || pl.revealed[i])) {
      visibleHazards.push(i);
    }
  }

  // Build masked turns: keep only visible / own rovers and known hazards/events, so DevTools cannot leak enemy info
  const maskedOreInitial = Array.from(mem.ore);
  const maskedTurns = fullReplay.turns.map((t, ti) => {
    const isCurrent = ti === fullReplay.turns.length - 1;
    const rovers = isCurrent
      ? t.rovers.filter(rv => rv[1] === seat || vis[rv[3] * g.W + rv[2]] === 1)
      : t.rovers.filter(rv => rv[1] === seat || mem.turnVis[ti]?.[rv[3] * g.W + rv[2]] === 1);

    const events = isCurrent
      ? t.events.filter(e => {
          if (e[0] === 'up' || e[0] === 'elim') return true;
          if (e[0] === 'spawn') return e[2] === seat || vis[g.vaults[e[2]][1] * g.W + g.vaults[e[2]][0]] === 1;
          if (e[0] === 'scan') return e[2] === seat;
          if (e[0] === 'haz') return vis[e[3] * g.W + e[2]] === 1 || sensed[e[3] * g.W + e[2]] === 1;
          if (e[0] === 'warp') {
            const c1 = e[2], c2 = e[3];
            return vis[c1] === 1 || vis[c2] === 1;
          }
          return true;
        })
      : [];

    return {
      t: t.t,
      rovers,
      banks: t.banks,
      levels: t.levels,
      alive: t.alive,
      ore: [],
      coins: isCurrent ? Array.from(mem.coins).map((val, idx) => [idx, val]).filter(([, val]) => val > 0) : [],
      events,
    };
  });

  // Save current visibility for turn history masking on subsequent turns
  mem.turnVis[g.turn] = new Uint8Array(vis);

  // Portals are part of map layout visually, but known exit links can be inspected via knownPortals
  const maskedReplay = {
    ...fullReplay,
    hazards: visibleHazards,
    ore: maskedOreInitial,
    turns: maskedTurns,
  };

  return {
    code: room.code,
    status: room.status,
    seat,
    spectator: false,
    turn: g.turn,
    maxTurns: g.cfg.max_turns,
    turnTimerSec: room.turnTimerSec,
    turnDeadlineMs: room.turnDeadlineMs,
    players: room.seats.map((s, idx) => ({
      index: idx,
      name: s.name,
      joined: Boolean(s.joined),
      connected: s.clients.size > 0,
      submitted: Boolean(room.submissions.has(idx)),
      locked: Boolean(room.locked.get(idx)),
      alive: g.pl[idx] ? !g.pl[idx].eliminated : false,
      bank: g.pl[idx]?.bank ?? 0,
    })),
    fullView: false,
    replay: maskedReplay,
    memory: {
      explored: Array.from(mem.explored),
      visible: Array.from(vis),
      sensed: Array.from(sensed),
      ore: Array.from(mem.ore),
      coins: Array.from(mem.coins),
      knownPortals: Array.from(pl.portal_known),
    },
    mySubmission: serializeSubmission(room.submissions.get(seat)),
    myLocked: Boolean(room.locked.get(seat)),
    result: null,
  };
}

export class RoomManager {
  constructor() {
    this.rooms = new Map();
    this.gcTimer = setInterval(() => this.gc(), 60_000);
    if (this.gcTimer.unref) this.gcTimer.unref();
  }

  gc() {
    const now = Date.now();
    for (const [code, room] of this.rooms) {
      if (now - room.lastActivity > ROOM_TTL_MS) {
        this.destroyRoom(code);
      }
    }
  }

  destroyRoom(code) {
    const room = this.rooms.get(code);
    if (!room) return;
    if (room.turnTimer) clearTimeout(room.turnTimer);
    for (const seat of room.seats) {
      for (const res of seat.clients) {
        try { res.end(); } catch {}
      }
      seat.clients.clear();
    }
    for (const res of room.spectators) {
      try { res.end(); } catch {}
    }
    room.spectators.clear();
    this.rooms.delete(code);
  }

  createRoom({
    playerName = 'Player 1',
    mapConfig = {},
    numPlayers = 2,
    seed = Math.floor(Math.random() * 999999) + 1,
    turnTimerSec = 0,
  }) {
    const nPlayers = Math.max(2, Math.min(4, Number(numPlayers) || 2));
    let code = makeRoomCode();
    while (this.rooms.has(code)) code = makeRoomCode();

    const g = new Game(mapConfig, nPlayers, Number(seed) || 1);
    const seats = Array.from({ length: nPlayers }, (_, idx) => ({
      index: idx,
      name: idx === 0 ? String(playerName || 'Player 1').slice(0, 24) : `Waiting P${idx + 1}`,
      token: idx === 0 ? makeToken() : makeToken(),
      joined: idx === 0,
      clients: new Set(),
      lastSeen: Date.now(),
    }));
    g.pl.forEach((p, idx) => { p.name = seats[idx].name; });

    const size = g.W * g.H;
    const memories = Array.from({ length: nPlayers }, () => ({
      explored: new Uint8Array(size),
      ore: new Int32Array(size),
      prevOre: new Int32Array(size),
      coins: new Int32Array(size),
      prevCoins: new Int32Array(size),
      turnVis: [],
    }));

    const room = {
      id: randomUUID(),
      code,
      game: g,
      baseConfig: { ...mapConfig },
      seed: Number(seed) || 1,
      numPlayers: nPlayers,
      status: 'waiting', // waiting -> playing -> finished
      seats,
      memories,
      spectators: new Set(),
      submissions: new Map(),
      locked: new Map(),
      turnTimerSec: Math.max(0, Math.min(300, Number(turnTimerSec) || 0)),
      turnTimer: null,
      turnDeadlineMs: null,
      lastActivity: Date.now(),
    };

    // Seed initial turn 0 memory
    for (let p = 0; p < nPlayers; p++) {
      const vis = g.visible(p);
      memories[p].turnVis[0] = new Uint8Array(vis);
      for (let i = 0; i < size; i++) {
        if (vis[i]) {
          memories[p].explored[i] = 1;
          memories[p].ore[i] = g.ore[i];
          memories[p].coins[i] = g.coins[i];
        }
      }
    }

    this.rooms.set(code, room);
    return {
      code,
      seat: 0,
      token: seats[0].token,
      snapshot: buildPlayerSnapshot(room, 0),
    };
  }

  getRoom(code) {
    const normalized = String(code || '').trim().toUpperCase();
    const room = this.rooms.get(normalized);
    if (!room) throw new Error(`Room "${normalized}" not found`);
    room.lastActivity = Date.now();
    return room;
  }

  authSeat(room, token) {
    if (!token || token === 'spectator') return null;
    const seat = room.seats.find(s => s.token === token);
    if (!seat) throw new Error('Invalid player token for this room');
    seat.lastSeen = Date.now();
    return seat.index;
  }

  joinRoom(code, { playerName = 'Player 2', spectator = false, preferredSeat = null }) {
    const room = this.getRoom(code);
    if (spectator) {
      return {
        code: room.code,
        seat: null,
        token: 'spectator',
        snapshot: buildPlayerSnapshot(room, null),
      };
    }

    let seat = null;
    if (preferredSeat !== null && room.seats[preferredSeat] && !room.seats[preferredSeat].joined) {
      seat = room.seats[preferredSeat];
    } else {
      seat = room.seats.find(s => !s.joined) || null;
    }

    if (!seat) {
      // Room seats full -> join as spectator automatically? No, throw explicit clear error or offer spectator
      throw new Error('All player seats in this room are taken. Join as spectator instead.');
    }

    seat.joined = true;
    seat.name = String(playerName || `Player ${seat.index + 1}`).slice(0, 24);
    seat.token = makeToken();
    seat.lastSeen = Date.now();
    room.game.pl[seat.index].name = seat.name;

    if (room.status === 'waiting' && room.seats.every(s => s.joined)) {
      room.status = 'playing';
      this.armTurnTimer(room);
    }

    this.broadcast(room, 'room_update');
    return {
      code: room.code,
      seat: seat.index,
      token: seat.token,
      snapshot: buildPlayerSnapshot(room, seat.index),
    };
  }

  getSnapshot(code, token) {
    const room = this.getRoom(code);
    const seat = this.authSeat(room, token);
    return buildPlayerSnapshot(room, seat);
  }

  attachSse(code, token, res) {
    const room = this.getRoom(code);
    const seat = this.authSeat(room, token);

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'Access-Control-Allow-Origin': '*',
    });

    const targetSet = seat !== null ? room.seats[seat].clients : room.spectators;
    targetSet.add(res);

    const pushEvent = (event, payload) => {
      try {
        res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
      } catch {}
    };

    pushEvent('state', buildPlayerSnapshot(room, seat));
    if (seat !== null) this.broadcast(room, 'presence');

    const hb = setInterval(() => {
      try { res.write(': ping\n\n'); } catch {}
    }, HEARTBEAT_MS);

    res.on('close', () => {
      clearInterval(hb);
      targetSet.delete(res);
      if (seat !== null && this.rooms.has(room.code)) {
        this.broadcast(room, 'presence');
      }
    });
  }

  broadcast(room, reason = 'state') {
    for (const seat of room.seats) {
      if (seat.clients.size === 0) continue;
      const payload = buildPlayerSnapshot(room, seat.index);
      const frame = `event: ${reason}\ndata: ${JSON.stringify(payload)}\n\n`;
      for (const res of seat.clients) {
        try { res.write(frame); } catch {}
      }
    }
    if (room.spectators.size > 0) {
      const payload = buildPlayerSnapshot(room, null);
      const frame = `event: ${reason}\ndata: ${JSON.stringify(payload)}\n\n`;
      for (const res of room.spectators) {
        try { res.write(frame); } catch {}
      }
    }
  }

  armTurnTimer(room) {
    if (room.turnTimer) {
      clearTimeout(room.turnTimer);
      room.turnTimer = null;
    }
    if (room.turnTimerSec <= 0 || room.game.gameOver() || room.status !== 'playing') {
      room.turnDeadlineMs = null;
      return;
    }
    const currentTurn = room.game.turn;
    room.turnDeadlineMs = Date.now() + room.turnTimerSec * 1000;
    room.turnTimer = setTimeout(() => {
      if (!this.rooms.has(room.code)) return;
      if (room.game.turn !== currentTurn || room.game.gameOver()) return;
      for (let p = 0; p < room.numPlayers; p++) {
        if (!room.game.pl[p].eliminated && !room.locked.get(p)) {
          if (!room.submissions.has(p)) {
            room.submissions.set(p, { upgrade: -1, spawn: -1, acts: new Map() });
          }
          room.locked.set(p, true);
        }
      }
      this.resolveIfReady(room);
    }, room.turnTimerSec * 1000);
  }

  submitTurn(code, token, { turn, commandLine = '', upgrade = -1, spawn = -1, acts = {}, lock = true }) {
    const room = this.getRoom(code);
    const seat = this.authSeat(room, token);
    if (seat === null) throw new Error('Spectators cannot submit commands');
    if (room.status === 'waiting') throw new Error('Waiting for all players to join before starting');
    if (room.game.gameOver()) throw new Error('Match is already over');
    if (room.game.pl[seat].eliminated) throw new Error('Your vault has been eliminated');
    if (Number(turn) !== room.game.turn) {
      return { stale: true, currentTurn: room.game.turn, snapshot: buildPlayerSnapshot(room, seat) };
    }

    let parsed;
    if (typeof commandLine === 'string' && commandLine.trim().length > 0) {
      const semi = commandLine.indexOf(';');
      const body = semi >= 0 ? commandLine.slice(semi + 1) : commandLine;
      parsed = room.game.parseCommands(seat, body);
    } else {
      const actMap = new Map();
      if (acts && typeof acts === 'object') {
        for (const [idStr, act] of Object.entries(acts)) {
          const id = Number(idStr);
          if (Number.isInteger(id) && act && typeof act === 'object') {
            actMap.set(id, act);
          }
        }
      }
      parsed = {
        upgrade: Number.isInteger(upgrade) ? upgrade : -1,
        spawn: Number.isInteger(spawn) ? spawn : -1,
        acts: actMap,
      };
    }

    room.submissions.set(seat, parsed);
    room.locked.set(seat, Boolean(lock));

    const resolved = this.resolveIfReady(room);
    if (!resolved) {
      this.broadcast(room, 'submission');
    }
    return {
      stale: false,
      resolved,
      snapshot: buildPlayerSnapshot(room, seat),
    };
  }

  resolveIfReady(room) {
    const g = room.game;
    if (g.gameOver() || room.status !== 'playing') return false;

    for (let p = 0; p < room.numPlayers; p++) {
      if (!g.pl[p].eliminated && !room.locked.get(p)) {
        return false;
      }
    }

    for (let p = 0; p < room.numPlayers; p++) {
      room.memories[p].prevOre.set(room.memories[p].ore);
      room.memories[p].prevCoins.set(room.memories[p].coins);
    }

    const inputs = Array.from({ length: room.numPlayers }, (_, p) =>
      room.submissions.get(p) ?? { upgrade: -1, spawn: -1, acts: new Map() }
    );
    g.advanceTurn(inputs);

    room.submissions.clear();
    room.locked.clear();

    if (g.gameOver()) {
      room.status = 'finished';
      if (room.turnTimer) {
        clearTimeout(room.turnTimer);
        room.turnTimer = null;
      }
      room.turnDeadlineMs = null;
    } else {
      this.armTurnTimer(room);
    }

    this.broadcast(room, 'turn_resolved');
    return true;
  }

  rematch(code, token, { swapSeats = false, newSeed = null } = {}) {
    const room = this.getRoom(code);
    const seat = this.authSeat(room, token);
    if (seat === null) throw new Error('Spectators cannot restart the match');

    if (swapSeats && room.numPlayers === 2) {
      const [s0, s1] = room.seats;
      room.seats = [
        { ...s1, index: 0 },
        { ...s0, index: 1 },
      ];
    }

    const seed = newSeed !== null ? Number(newSeed) || 1 : ((room.seed * 1664525 + 1013904223) >>> 0) % 999999 + 1;
    room.seed = seed;
    const g = new Game(room.baseConfig, room.numPlayers, seed);
    g.pl.forEach((p, idx) => { p.name = room.seats[idx].name; });

    const size = g.W * g.H;
    room.game = g;
    room.memories = Array.from({ length: room.numPlayers }, () => ({
      explored: new Uint8Array(size),
      ore: new Int32Array(size),
      prevOre: new Int32Array(size),
      coins: new Int32Array(size),
      prevCoins: new Int32Array(size),
      turnVis: [],
    }));
    for (let p = 0; p < room.numPlayers; p++) {
      const vis = g.visible(p);
      room.memories[p].turnVis[0] = new Uint8Array(vis);
      for (let i = 0; i < size; i++) {
        if (vis[i]) {
          room.memories[p].explored[i] = 1;
          room.memories[p].ore[i] = g.ore[i];
          room.memories[p].coins[i] = g.coins[i];
        }
      }
    }

    room.submissions.clear();
    room.locked.clear();
    room.status = room.seats.every(s => s.joined) ? 'playing' : 'waiting';
    if (room.status === 'playing') this.armTurnTimer(room);
    this.broadcast(room, 'rematch');
    return {
      snapshot: buildPlayerSnapshot(room, seat),
    };
  }
}
