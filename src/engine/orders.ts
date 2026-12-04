import type { Game } from '../engine/game.ts';
import { Cls, DX, DY, type Action, type Rover } from '../engine/types.ts';

export type StandingOrder =
  | { kind: 'goto'; tx: number; ty: number }
  | { kind: 'path'; cells: number[]; cursor: number }
  | { kind: 'automine'; state: 'mine' | 'return' };

export interface PlayerMemory {
  seenEver: Uint8Array;
  tileType: string[]; // '.', '#', '~', 'P', 'H', '?'
  lastOre: Int32Array;
  lastCoins: Int32Array;
}

export function createMemory(w: number, h: number): PlayerMemory {
  return {
    seenEver: new Uint8Array(w * h),
    tileType: new Array(w * h).fill('?'),
    lastOre: new Int32Array(w * h),
    lastCoins: new Int32Array(w * h),
  };
}

export function updateMemoryFromGame(mem: PlayerMemory, game: Game, player: number): void {
  const vis = game.visible(player);
  const sen = game.sensed(player);
  for (let i = 0; i < vis.length; i++) {
    if (!vis[i]) continue;
    mem.seenEver[i] = 1;
    mem.tileType[i] = game.rock[i]
      ? '#'
      : game.portal_at[i] >= 0
        ? 'P'
        : game.hazard[i] && (sen[i] || game.pl[player].revealed[i])
          ? 'H'
          : game.oil[i]
            ? '~'
            : '.';
    mem.lastOre[i] = game.ore[i];
    mem.lastCoins[i] = game.coins[i];
  }
}

export interface BoardNavView {
  W: number;
  H: number;
  rock: ArrayLike<number>;
  oil: ArrayLike<number>;
  ore: ArrayLike<number>;
  sites: [number, number][];
  cfg: { deposit_range: number };
  idx(x: number, y: number): number;
  cargoCap(player: number, cls: Cls): number;
}

export function bfsPath(
  game: BoardNavView,
  mem: PlayerMemory | null,
  sx: number,
  sy: number,
  isGoal: (x: number, y: number) => boolean,
  blocked: Set<number>,
  avoidOil = true,
): number[] {
  if (isGoal(sx, sy)) return [];
  const W = game.W;
  const H = game.H;
  const startIdx = sy * W + sx;
  const parent = new Int32Array(W * H).fill(-1);
  const firstDir = new Int8Array(W * H).fill(-1);
  const visited = new Uint8Array(W * H);
  visited[startIdx] = 1;
  const q: number[] = [startIdx];

  for (let head = 0; head < q.length; head++) {
    const cur = q[head];
    const cx = cur % W;
    const cy = Math.trunc(cur / W);
    for (let d = 0; d < 4; d++) {
      const nx = cx + DX[d];
      const ny = cy + DY[d];
      if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
      const ni = ny * W + nx;
      if (visited[ni] || blocked.has(ni)) continue;
      const t = mem ? mem.tileType[ni] : game.rock[ni] ? '#' : game.oil[ni] ? '~' : '.';
      if (t === '#' || t === 'H') continue;
      if (avoidOil && t === '~') continue;
      visited[ni] = 1;
      parent[ni] = cur;
      firstDir[ni] = d;
      if (isGoal(nx, ny)) {
        const path: number[] = [];
        let p = ni;
        while (p !== startIdx) {
          path.push(p);
          p = parent[p];
        }
        path.reverse();
        return path;
      }
      q.push(ni);
    }
  }
  return [];
}

export function stepDirToward(
  game: BoardNavView,
  mem: PlayerMemory | null,
  sx: number,
  sy: number,
  isGoal: (x: number, y: number) => boolean,
  blocked: Set<number>,
): number | null {
  let path = bfsPath(game, mem, sx, sy, isGoal, blocked, true);
  if (path.length === 0) path = bfsPath(game, mem, sx, sy, isGoal, blocked, false);
  if (path.length === 0) return null;
  const nextCell = path[0];
  const nx = nextCell % game.W;
  const ny = Math.trunc(nextCell / game.W);
  for (let d = 0; d < 4; d++) {
    if (sx + DX[d] === nx && sy + DY[d] === ny) return d;
  }
  return null;
}

export function resolveStandingOrder(
  game: BoardNavView,
  mem: PlayerMemory | null,
  rover: Rover,
  order: StandingOrder,
  blocked: Set<number>,
): { action: Action | null; done: boolean; updatedOrder?: StandingOrder } {
  if (rover.stuck) return { action: null, done: false };
  const player = rover.owner;
  const [vx, vy] = game.sites[player];

  if (order.kind === 'goto') {
    if (rover.x === order.tx && rover.y === order.ty) {
      return { action: null, done: true };
    }
    const dir = stepDirToward(game, mem, rover.x, rover.y, (x, y) => x === order.tx && y === order.ty, blocked);
    if (dir === null) return { action: null, done: false };
    return { action: { kind: 'M', dir }, done: false };
  }

  if (order.kind === 'path') {
    let idx = order.cursor;
    while (idx < order.cells.length && order.cells[idx] === rover.y * game.W + rover.x) {
      idx++;
    }
    if (idx >= order.cells.length) {
      return { action: null, done: true };
    }
    const targetCell = order.cells[idx];
    const tx = targetCell % game.W;
    const ty = Math.trunc(targetCell / game.W);
    for (let d = 0; d < 4; d++) {
      if (rover.x + DX[d] === tx && rover.y + DY[d] === ty) {
        if (blocked.has(targetCell)) return { action: null, done: false, updatedOrder: { ...order, cursor: idx } };
        return { action: { kind: 'M', dir: d }, done: false, updatedOrder: { ...order, cursor: idx + 1 } };
      }
    }
    // Bridge gap to next checkpoint via BFS if user clicked non-adjacent checkpoints
    const dir = stepDirToward(game, mem, rover.x, rover.y, (gx, gy) => gx === tx && gy === ty, blocked);
    if (dir === null) return { action: null, done: false, updatedOrder: { ...order, cursor: idx } };
    return { action: { kind: 'M', dir }, done: false, updatedOrder: { ...order, cursor: idx } };
  }

  // automine
  const cap = game.cargoCap(player, rover.cls);
  const canMine = rover.cls !== Cls.CARRIER;
  if (!canMine) return { action: null, done: true };

  if (order.state === 'return' || rover.cargo >= cap) {
    if (Math.abs(rover.x - vx) + Math.abs(rover.y - vy) <= game.cfg.deposit_range) {
      // Already depositing at turn end; switch back to mining next turn
      return { action: null, done: false, updatedOrder: { kind: 'automine', state: 'mine' } };
    }
    const dir = stepDirToward(
      game,
      mem,
      rover.x,
      rover.y,
      (x, y) => Math.abs(x - vx) + Math.abs(y - vy) <= game.cfg.deposit_range,
      blocked,
    );
    if (dir === null) return { action: null, done: false };
    return { action: { kind: 'M', dir }, done: false, updatedOrder: { kind: 'automine', state: 'return' } };
  }

  const curIdx = game.idx(rover.x, rover.y);
  const oreHere = mem ? (mem.seenEver[curIdx] ? game.ore[curIdx] : 0) : game.ore[curIdx];
  if (oreHere > 0) {
    return { action: { kind: 'X' }, done: false };
  }

  const dir = stepDirToward(
    game,
    mem,
    rover.x,
    rover.y,
    (x, y) => {
      const idx = game.idx(x, y);
      const o = mem ? (mem.seenEver[idx] ? mem.lastOre[idx] : 0) : game.ore[idx];
      return o > 0 && !blocked.has(idx);
    },
    blocked,
  );
  if (dir === null) return { action: null, done: false };
  return { action: { kind: 'M', dir }, done: false };
}
