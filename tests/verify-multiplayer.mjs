import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const port = 4181;
const srv = spawn(process.execPath, ['--experimental-strip-types', 'server/bridge.mjs'], {
  env: { ...process.env, PORT: String(port) },
  stdio: ['ignore', 'pipe', 'pipe'],
});

async function api(pathname, body) {
  const res = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method: body !== undefined ? 'POST' : 'GET',
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json() };
}

try {
  let ready = false;
  for (let i = 0; i < 30; i++) {
    try {
      const r = await api('/api/health');
      if (r.status === 200 && r.data.ok) {
        ready = true;
        break;
      }
    } catch {}
    await delay(150);
  }
  assert.ok(ready, 'Bridge server must boot');

  // 1. Create room as P0
  const createRes = await api('/api/room/create', {
    playerName: 'Alice',
    mapConfig: { width: 36, height: 24, max_turns: 300 },
    numPlayers: 2,
    seed: 11,
  });
  assert.equal(createRes.status, 200);
  assert.equal(createRes.data.ok, true);
  assert.equal(createRes.data.seat, 0);
  const { code, token: p0Token } = createRes.data;
  assert.equal(createRes.data.snapshot.status, 'waiting');

  // Cannot submit while waiting for P1
  const waitSub = await api(`/api/room/${code}/submit`, { token: p0Token, turn: 0, lock: true });
  assert.equal(waitSub.status, 400);

  // 2. Join room as P1
  const joinRes = await api(`/api/room/${code}/join`, { playerName: 'Bob' });
  assert.equal(joinRes.status, 200);
  assert.equal(joinRes.data.seat, 1);
  const p1Token = joinRes.data.token;
  assert.equal(joinRes.data.snapshot.status, 'playing');

  // Strict Fog of War check: P0 must only see own initial rover (owner === 0)
  const p0State = await api(`/api/room/${code}/state?token=${p0Token}`);
  assert.equal(p0State.data.snapshot.fullView, false);
  const p0VisibleRovers = p0State.data.snapshot.replay.turns[0].rovers;
  assert.ok(p0VisibleRovers.length >= 1, 'P0 sees own initial rover');
  assert.ok(p0VisibleRovers.every(rv => rv[1] === 0), 'P0 must not receive enemy rover beyond Fog of War');

  // Auth error check
  const badAuth = await api(`/api/room/${code}/state?token=badtoken`);
  assert.equal(badAuth.status, 403);

  // 404 check
  const missingRoom = await api('/api/room/NOPE99/state?token=abc');
  assert.equal(missingRoom.status, 404);

  // Stale turn check
  const staleRes = await api(`/api/room/${code}/submit`, {
    token: p0Token,
    turn: 99,
    spawn: 1,
    lock: true,
  });
  assert.equal(staleRes.status, 200);
  assert.equal(staleRes.data.stale, true);

  // 3. Open SSE stream for P0 and verify turn_resolved fires when both lock in
  const ac = new AbortController();
  let gotTurnResolved = false;
  const ssePromise = (async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/room/${code}/events?token=${p0Token}`, {
      signal: ac.signal,
    });
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      if (buf.includes('event: turn_resolved')) {
        gotTurnResolved = true;
        break;
      }
    }
  })().catch(() => {});

  // P0 spawns MINER (1), moves rover #1 East (1)
  const s0 = await api(`/api/room/${code}/submit`, {
    token: p0Token,
    turn: 0,
    spawn: 1,
    acts: { '1': { kind: 'M', dir: 1 } },
    lock: true,
  });
  assert.equal(s0.data.resolved, false);

  // P1 spawns SCOUT (3)
  const s1 = await api(`/api/room/${code}/submit`, {
    token: p1Token,
    turn: 0,
    spawn: 3,
    acts: {},
    lock: true,
  });
  assert.equal(s1.data.resolved, true);
  assert.equal(s1.data.snapshot.turn, 1);
  assert.equal(s1.data.snapshot.replay.turns.length, 2);

  // Wait briefly for SSE delivery
  for (let i = 0; i < 20 && !gotTurnResolved; i++) await delay(50);
  assert.ok(gotTurnResolved, 'SSE client must receive turn_resolved event');
  ac.abort();
  await ssePromise;

  // 4. Rematch resets back to turn 0
  const rematchRes = await api(`/api/room/${code}/rematch`, { token: p0Token, newSeed: 22 });
  assert.equal(rematchRes.status, 200);
  assert.equal(rematchRes.data.snapshot.turn, 0);
  assert.equal(rematchRes.data.snapshot.replay.seed, 22);

  console.log('ALL MULTIPLAYER ROOM VERIFICATION CHECKS PASSED!');
} finally {
  srv.kill('SIGTERM');
}
