import { CONFIG_KEYS, DEFAULT_CONFIG, upgradeCost, validateConfig, type Config } from './config.ts';
import { Rng } from './rng.ts';
import {
  CLS_NAMES,
  Cls,
  DIRC,
  DX,
  DY,
  NCLS,
  UP_NAMES,
  Up,
  type Action,
  type ClassStats,
  type MatchResult,
  type Player,
  type ReplayData,
  type ReplayEvent,
  type ReplayTurn,
  type Rover,
  type TurnInput,
} from './types.ts';

function oneLine(s: string, maxLen = 120): string {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    out += code < 0x20 ? ' ' : s[i];
  }
  if (out.length > maxLen) out = out.slice(0, maxLen) + '...';
  return out;
}

export function makeEmptyPlayer(w: number, h: number, portalCount: number, bank: number): Player {
  return {
    name: '',
    bank,
    lvl: [0, 0, 0, 0, 0],
    eliminated: false,
    elim_turn: -1,
    elim_reason: '',
    strikes: 0,
    timeouts: 0,
    think_ms_total: 0,
    think_ms_max: 0,
    answers: 0,
    revealed: new Uint8Array(w * h),
    portal_known: new Uint8Array(portalCount),
    mined: 0,
    deposited: 0,
    raided: 0,
    raided_from: 0,
    picked: 0,
    transferred: 0,
    kills: 0,
    lost: 0,
    spawned: 0,
    scans: 0,
    spawned_cls: [0, 0, 0, 0],
    warnings: [],
  };
}

export function createTurnInput(): TurnInput {
  return { acts: new Map(), spawn: -1, upgrade: -1 };
}

export function turnInputToCommandLine(turn: number, input: TurnInput): string {
  const parts: string[] = [String(turn)];
  if (input.spawn !== -1) parts.push(`S ${CLS_NAMES[input.spawn]}`);
  if (input.upgrade !== -1) parts.push(`U ${UP_NAMES[input.upgrade]}`);
  for (const [id, act] of input.acts.entries()) {
    if (act.kind === 'M' && act.dir !== undefined) parts.push(`M ${id} ${DIRC[act.dir]}`);
    else if (act.kind === 'X') parts.push(`X ${id}`);
    else if (act.kind === 'R') parts.push(`R ${id}`);
    else if (act.kind === 'A' && act.target !== undefined) parts.push(`A ${id} ${act.target}`);
    else if (act.kind === 'T' && act.target !== undefined) {
      parts.push(act.amount && act.amount > 0 ? `T ${id} ${act.target} ${act.amount}` : `T ${id} ${act.target}`);
    }
  }
  return parts.join(';');
}

export class Game {
  cfg: Config;
  P: number;
  W: number;
  H: number;
  seed: number;

  rock!: Uint8Array;
  hazard!: Uint8Array;
  oil!: Uint8Array;
  ore!: Int32Array;
  coins!: Int32Array;
  portal_at!: Int32Array;
  portals: [number, number][] = [];
  sites: [number, number][] = [];
  rovers: Rover[] = [];
  pl: Player[] = [];
  next_id = 0;
  turn = 0;

  // Replay tracking
  events: ReplayEvent[] = [];
  replay_turns: ReplayTurn[] = [];
  ore_prev!: Int32Array;
  coins_prev!: Int32Array;
  initial_ore: number[] = [];
  initial_hazards: number[] = [];

  constructor(config: Partial<Config> = {}, players = 2, seed = 1, skipInit = false) {
    this.cfg = { ...DEFAULT_CONFIG, ...config };
    validateConfig(this.cfg);
    if (players !== 1 && players !== 2 && players !== 4) {
      throw new Error('supported player counts: 1 (testing), 2, 4');
    }
    this.P = players;
    this.W = this.cfg.width;
    this.H = this.cfg.height;
    this.seed = seed;

    if (skipInit) return;

    this.generate();
    this.pl = [];
    for (let p = 0; p < this.P; p++) {
      const player = makeEmptyPlayer(this.W, this.H, this.portals.length, this.cfg.start_bank);
      player.name = `Player ${p + 1}`;
      this.pl.push(player);
    }

    const OFF: [number, number][] = [
      [0, 0],
      [1, 0],
      [0, 1],
      [1, 1],
      [-1, 0],
      [0, -1],
    ];
    for (let p = 0; p < this.P; p++) {
      for (let k = 0; k < this.cfg.start_rovers; k++) {
        const [x, y] = this.orbit(this.sites[0][0] + OFF[k][0], this.sites[0][1] + OFF[k][1])[p];
        this.rovers.push({
          id: this.next_id++,
          owner: p,
          x,
          y,
          hp: this.maxHp(p, Cls.STANDARD),
          cargo: 0,
          cls: Cls.STANDARD,
          stuck: 0,
        });
      }
    }

    this.ore_prev = new Int32Array(this.ore);
    this.coins_prev = new Int32Array(this.coins);
    this.initial_ore = Array.from(this.ore);
    this.initial_hazards = [];
    for (let i = 0; i < this.W * this.H; i++) {
      if (this.hazard[i]) this.initial_hazards.push(i);
    }
    this.recordTurn(); // turn 0
  }

  clone(): Game {
    const g = new Game(this.cfg, this.P, this.seed, true);
    g.rock = new Uint8Array(this.rock);
    g.hazard = new Uint8Array(this.hazard);
    g.oil = new Uint8Array(this.oil);
    g.ore = new Int32Array(this.ore);
    g.coins = new Int32Array(this.coins);
    g.portal_at = new Int32Array(this.portal_at);
    g.portals = this.portals.map(([a, b]) => [a, b]);
    g.sites = this.sites.map(([a, b]) => [a, b]);
    g.rovers = this.rovers.map(r => ({ ...r }));
    g.pl = this.pl.map(p => ({
      ...p,
      lvl: [...p.lvl] as [number, number, number, number, number],
      revealed: new Uint8Array(p.revealed),
      portal_known: new Uint8Array(p.portal_known),
      spawned_cls: [...p.spawned_cls] as [number, number, number, number],
      warnings: [...p.warnings],
    }));
    g.next_id = this.next_id;
    g.turn = this.turn;
    g.events = this.events.map(e => [...e] as ReplayEvent);
    g.replay_turns = [...this.replay_turns];
    g.ore_prev = new Int32Array(this.ore_prev);
    g.coins_prev = new Int32Array(this.coins_prev);
    g.initial_ore = [...this.initial_ore];
    g.initial_hazards = [...this.initial_hazards];
    return g;
  }

  static fromReplay(replay: ReplayData, targetTurn: number): Game {
    const cfg: Config = { ...DEFAULT_CONFIG, ...replay.config };
    const g = new Game(cfg, replay.num_players, replay.seed, true);
    const size = g.W * g.H;
    g.rock = new Uint8Array(size);
    for (let i = 0; i < size; i++) g.rock[i] = replay.rock[i] === '1' ? 1 : 0;
    g.oil = new Uint8Array(size);
    for (const c of replay.oil) g.oil[c] = 1;
    g.portals = replay.portals.map(([a, b]) => [a, b]);
    g.portal_at = new Int32Array(size).fill(-1);
    g.portals.forEach(([a, b], idx) => {
      g.portal_at[a] = idx;
      g.portal_at[b] = idx;
    });
    g.sites = replay.vaults.map(([x, y]) => [x, y]);
    g.hazard = new Uint8Array(size);
    for (const c of replay.hazards) g.hazard[c] = 1;
    g.ore = Int32Array.from(replay.ore);
    g.coins = new Int32Array(size);

    g.pl = [];
    for (let p = 0; p < g.P; p++) {
      const player = makeEmptyPlayer(g.W, g.H, g.portals.length, cfg.start_bank);
      player.name = replay.players[p] || `Player ${p + 1}`;
      g.pl.push(player);
    }

    const clampedTurn = Math.max(0, Math.min(targetTurn, replay.turns.length - 1));
    let maxId = -1;
    g.initial_ore = [...replay.ore];
    g.initial_hazards = [...replay.hazards];
    g.ore_prev = new Int32Array(g.ore);
    g.coins_prev = new Int32Array(g.coins);
    g.replay_turns = [];

    for (let ti = 0; ti <= clampedTurn; ti++) {
      const rt = replay.turns[ti];
      g.turn = rt.t;
      for (const [cell, val] of rt.ore) g.ore[cell] = val;
      for (const [cell, val] of rt.coins) g.coins[cell] = val;
      for (let p = 0; p < g.P; p++) {
        g.pl[p].bank = rt.banks[p];
        g.pl[p].lvl = [...rt.levels[p]] as [number, number, number, number, number];
        if (rt.alive[p] === 0 && !g.pl[p].eliminated) {
          g.pl[p].eliminated = true;
          g.pl[p].elim_turn = rt.t;
        }
      }
      g.rovers = rt.rovers.map(([id, owner, x, y, hp, cargo, cls, stuck]) => {
        if (id > maxId) maxId = id;
        return { id, owner, x, y, hp, cargo, cls: cls as Cls, stuck };
      });
      for (const ev of rt.events) {
        if (ev[0] === 'haz') {
          const hx = ev[2];
          const hy = ev[3];
          g.hazard[g.idx(hx, hy)] = 0;
        } else if (ev[0] === 'warp') {
          const fromCell = ev[2];
          const pid = g.portal_at[fromCell];
          const roverId = ev[1];
          const rv = g.rovers.find(r => r.id === roverId);
          if (pid >= 0 && rv) g.pl[rv.owner].portal_known[pid] = 1;
        } else if (ev[0] === 'scan') {
          const roverId = ev[1];
          const owner = ev[2];
          const rv = g.rovers.find(r => r.id === roverId);
          if (rv) {
            const s = g.cfg.scan_radius;
            for (let dy = -s; dy <= s; dy++) {
              for (let dx = -s; dx <= s; dx++) {
                if (Game.inRadius(dx, dy, s) && g.inb(rv.x + dx, rv.y + dy)) {
                  const ci = g.idx(rv.x + dx, rv.y + dy);
                  if (g.hazard[ci]) g.pl[owner].revealed[ci] = 1;
                }
              }
            }
          }
        } else if (ev[0] === 'dep') {
          const roverId = ev[1];
          const amt = ev[2];
          const rv = g.rovers.find(r => r.id === roverId);
          if (rv) g.pl[rv.owner].deposited += amt;
        } else if (ev[0] === 'elim') {
          g.pl[ev[1]].elim_reason = ev[2];
        }
      }
      g.ore_prev = new Int32Array(g.ore);
      g.coins_prev = new Int32Array(g.coins);
      g.replay_turns.push(rt);
    }
    g.next_id = maxId + 1;
    return g;
  }

  // ------------------------------------------------------------------ helpers
  idx(x: number, y: number): number {
    return y * this.W + x;
  }

  inb(x: number, y: number): boolean {
    return x >= 0 && y >= 0 && x < this.W && y < this.H;
  }

  static inRadius(dx: number, dy: number, r: number): boolean {
    return dx * dx + dy * dy <= r * r + r;
  }

  static manhattan(x1: number, y1: number, x2: number, y2: number): number {
    return Math.abs(x1 - x2) + Math.abs(y1 - y2);
  }

  cls(c: Cls): ClassStats {
    const cfg = this.cfg;
    switch (c) {
      case Cls.MINER:
        return {
          cost: cfg.miner_cost,
          hp: cfg.miner_hp,
          cargo: cfg.miner_cargo,
          mine: cfg.miner_mine,
          attack: cfg.miner_attack,
          vision: cfg.miner_vision,
          sense: cfg.miner_sense,
        };
      case Cls.CARRIER:
        return {
          cost: cfg.carrier_cost,
          hp: cfg.carrier_hp,
          cargo: cfg.carrier_cargo,
          mine: cfg.carrier_mine,
          attack: cfg.carrier_attack,
          vision: cfg.carrier_vision,
          sense: cfg.carrier_sense,
        };
      case Cls.SCOUT:
        return {
          cost: cfg.scout_cost,
          hp: cfg.scout_hp,
          cargo: cfg.scout_cargo,
          mine: cfg.scout_mine,
          attack: cfg.scout_attack,
          vision: cfg.scout_vision,
          sense: cfg.scout_sense,
        };
      default:
        return { cost: cfg.spawn_cost, hp: 100, cargo: 100, mine: 100, attack: 100, vision: 0, sense: 0 };
    }
  }

  minSpawnCost(): number {
    let m = Number.MAX_SAFE_INTEGER;
    for (let c = 0; c < NCLS; c++) m = Math.min(m, this.cls(c as Cls).cost);
    return m;
  }

  maxHp(p: number, c: Cls): number {
    return Math.max(1, Math.trunc(((this.cfg.base_hp + this.cfg.up_hp * this.pl[p].lvl[Up.ARMOR]) * this.cls(c).hp) / 100));
  }

  cargoCap(p: number, c: Cls): number {
    return Math.trunc(((this.cfg.base_cargo + this.cfg.up_cargo * this.pl[p].lvl[Up.CARGO]) * this.cls(c).cargo) / 100);
  }

  mineRate(p: number, c: Cls): number {
    return Math.trunc(((this.cfg.base_mine + this.cfg.up_mine * this.pl[p].lvl[Up.DRILL]) * this.cls(c).mine) / 100);
  }

  attackDmg(p: number, c: Cls): number {
    return Math.trunc(((this.cfg.base_attack + this.cfg.up_attack * this.pl[p].lvl[Up.WEAPON]) * this.cls(c).attack) / 100);
  }

  vision(p: number, c: Cls): number {
    return this.cfg.base_vision + this.cfg.up_vision * this.pl[p].lvl[Up.SENSOR] + this.cls(c).vision;
  }

  sense(p: number, c: Cls): number {
    return this.cfg.base_sense + this.cfg.up_sense * this.pl[p].lvl[Up.SENSOR] + this.cls(c).sense;
  }

  alivePlayers(): number {
    let n = 0;
    for (const p of this.pl) if (!p.eliminated) n++;
    return n;
  }

  roverCount(p: number): number {
    let n = 0;
    for (const r of this.rovers) if (r.owner === p) n++;
    return n;
  }

  partner(cell: number): number {
    const [a, b] = this.portals[this.portal_at[cell]];
    return cell === a ? b : a;
  }

  gameOver(): boolean {
    if (this.turn >= this.cfg.max_turns) return true;
    return this.P >= 2 ? this.alivePlayers() <= 1 : this.alivePlayers() === 0;
  }

  orbit(x: number, y: number): [number, number][] {
    const W = this.W;
    const H = this.H;
    if (this.P === 4) {
      return [
        [x, y],
        [W - 1 - x, y],
        [W - 1 - x, H - 1 - y],
        [x, H - 1 - y],
      ];
    }
    return [
      [x, y],
      [W - 1 - x, H - 1 - y],
    ];
  }

  // ------------------------------------------------------------------ map generation
  private generate(): void {
    const rng = new Rng(this.seed);
    for (let attempt = 0; attempt < 50; attempt++) {
      if (this.tryGenerate(rng)) return;
    }
    throw new Error('map generation failed for this seed/size');
  }

  private tryGenerate(rng: Rng): boolean {
    const W = this.W;
    const H = this.H;
    const size = W * H;
    const cfg = this.cfg;

    this.rock = new Uint8Array(size);
    this.hazard = new Uint8Array(size);
    this.oil = new Uint8Array(size);
    this.ore = new Int32Array(size);
    this.coins = new Int32Array(size);
    this.portal_at = new Int32Array(size).fill(-1);
    this.portals = [];

    const canonical = (x: number, y: number): boolean => {
      const me = this.idx(x, y);
      for (const [a, b] of this.orbit(x, y)) {
        if (this.idx(a, b) < me) return false;
      }
      return true;
    };

    const setOrbit = (g: Uint8Array, x: number, y: number, v: number) => {
      for (const [a, b] of this.orbit(x, y)) {
        if (this.inb(a, b)) g[this.idx(a, b)] = v;
      }
    };

    // 1. noise + cellular-automaton smoothing -> rock blobs
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        if (canonical(x, y)) setOrbit(this.rock, x, y, rng.pct() < cfg.rock_pct ? 1 : 0);
      }
    }
    for (let it = 0; it < 3; it++) {
      const nxt = new Uint8Array(this.rock);
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          let c = 0;
          for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
              if ((dx !== 0 || dy !== 0) && this.inb(x + dx, y + dy)) {
                c += this.rock[this.idx(x + dx, y + dy)];
              }
            }
          }
          if (c >= 5) nxt[this.idx(x, y)] = 1;
          else if (c <= 3) nxt[this.idx(x, y)] = 0;
        }
      }
      this.rock = nxt;
    }

    // 2. vault sites near the corners
    const vx = Math.trunc(W / 6) + rng.range(0, Math.max(0, Math.trunc(W / 12)));
    const vy = Math.trunc(H / 6) + rng.range(0, Math.max(0, Math.trunc(H / 12)));
    this.sites = this.orbit(vx, vy);
    const cx = Math.trunc(W / 2);
    const cy = Math.trunc(H / 2);

    const clearDisc = (x0: number, y0: number, r2: number) => {
      for (let dy = -3; dy <= 3; dy++) {
        for (let dx = -3; dx <= 3; dx++) {
          if (dx * dx + dy * dy <= r2 && this.inb(x0 + dx, y0 + dy)) {
            setOrbit(this.rock, x0 + dx, y0 + dy, 0);
          }
        }
      }
    };
    clearDisc(vx, vy, 5);
    clearDisc(cx, cy, 5);

    // 3. guaranteed 2-wide corridor vault -> centre
    for (let x = vx, y = vy; x !== cx || y !== cy; ) {
      const rx = Math.abs(cx - x);
      const ry = Math.abs(cy - y);
      if (rng.range(1, rx + ry) <= rx) x += cx > x ? 1 : -1;
      else y += cy > y ? 1 : -1;
      setOrbit(this.rock, x, y, 0);
      if (this.inb(x + 1, y)) setOrbit(this.rock, x + 1, y, 0);
      if (this.inb(x, y + 1)) setOrbit(this.rock, x, y + 1, 0);
    }

    // 4. fill unreachable pockets; every vault must be reachable
    const seen = new Uint8Array(size);
    const q: number[] = [this.idx(vx, vy)];
    seen[q[0]] = 1;
    for (let h = 0; h < q.length; h++) {
      const x = q[h] % W;
      const y = Math.trunc(q[h] / W);
      for (let d = 0; d < 4; d++) {
        const nx = x + DX[d];
        const ny = y + DY[d];
        if (this.inb(nx, ny)) {
          const ni = this.idx(nx, ny);
          if (!this.rock[ni] && !seen[ni]) {
            seen[ni] = 1;
            q.push(ni);
          }
        }
      }
    }
    for (const [sx, sy] of this.sites) {
      if (!seen[this.idx(sx, sy)]) return false;
    }
    for (let i = 0; i < size; i++) {
      if (!this.rock[i] && !seen[i]) this.rock[i] = 1;
    }

    const nearVault = (x: number, y: number, r2: number): boolean => {
      for (const [sx, sy] of this.sites) {
        if ((x - sx) * (x - sx) + (y - sy) * (y - sy) <= r2) return true;
      }
      return false;
    };

    // 5. ore clusters
    const acc = new Float64Array(size); // exact integer values < 1e6, stored via Math.trunc
    const addCluster = (x0: number, y0: number, r: number, peak: number) => {
      const R2 = (r + 1) * (r + 1);
      for (const [ox, oy] of this.orbit(x0, y0)) {
        for (let dy = -r; dy <= r; dy++) {
          for (let dx = -r; dx <= r; dx++) {
            const d2 = dx * dx + dy * dy;
            const x = ox + dx;
            const y = oy + dy;
            if (d2 <= r * r + r && this.inb(x, y)) {
              acc[this.idx(x, y)] += Math.trunc((peak * (R2 - d2)) / R2);
            }
          }
        }
      }
    };
    for (let k = 0; k < cfg.ore_clusters; k++) {
      for (let tries = 0; tries < 60; tries++) {
        const x = rng.range(0, W - 1);
        const y = rng.range(0, H - 1);
        if (this.rock[this.idx(x, y)] || nearVault(x, y, 25)) continue;
        // C++ evaluates function arguments right-to-left on the reference compiler
        const cp = Math.trunc((cfg.ore_peak * rng.range(60, 100)) / 100);
        const cr = rng.range(2, 4);
        addCluster(x, y, cr, cp);
        break;
      }
    }
    addCluster(cx, cy, 4, Math.trunc((cfg.ore_peak * 13) / 10));
    const hy = vy + rng.range(2, 4);
    const hx = vx + rng.range(3, 5);
    addCluster(hx, hy, 2, Math.trunc(cfg.ore_peak / 2));

    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        if (!canonical(x, y)) continue;
        const noise = rng.range(70, 100);
        const sprinkle = rng.pct() < 4 ? rng.range(10, 40) : 0;
        for (const [a, b] of this.orbit(x, y)) {
          const i = this.idx(a, b);
          this.ore[i] = this.rock[i] ? 0 : Math.min(400, Math.trunc((acc[i] * noise) / 100) + sprinkle);
        }
      }
    }
    for (const [sx, sy] of this.sites) this.ore[this.idx(sx, sy)] = 0;

    // 6. oil patches
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        if (!canonical(x, y) || this.rock[this.idx(x, y)] || nearVault(x, y, 20) || rng.pct() >= cfg.oil_pct) continue;
        setOrbit(this.oil, x, y, 1);
        for (let d = 0; d < 4; d++) {
          const nx = x + DX[d];
          const ny = y + DY[d];
          if (rng.pct() < 55 && this.inb(nx, ny) && !this.rock[this.idx(nx, ny)] && !nearVault(nx, ny, 20)) {
            setOrbit(this.oil, nx, ny, 1);
          }
        }
      }
    }
    for (let i = 0; i < size; i++) if (this.rock[i]) this.oil[i] = 0;

    // 7. portal pairs
    for (let k = 0; k < cfg.portal_pairs; k++) {
      for (let tries = 0; tries < 400; tries++) {
        const ax = rng.range(0, W - 1);
        const ay = rng.range(0, H - 1);
        const bx = rng.range(0, W - 1);
        const by = rng.range(0, H - 1);
        if (Game.manhattan(ax, ay, bx, by) < Math.trunc((W + H) / 3)) continue;
        const oa = this.orbit(ax, ay);
        const ob = this.orbit(bx, by);
        const cells = new Set<number>();
        for (const pt of oa) cells.add(this.idx(pt[0], pt[1]));
        for (const pt of ob) cells.add(this.idx(pt[0], pt[1]));
        if (cells.size !== oa.length + ob.length) continue;

        let ok = true;
        const cellArr = Array.from(cells);
        for (const c1 of cellArr) {
          for (const c2 of cellArr) {
            if (c1 < c2 && Game.manhattan(c1 % W, Math.trunc(c1 / W), c2 % W, Math.trunc(c2 / W)) < 4) {
              ok = false;
            }
          }
        }
        for (const c of cellArr) {
          const x = c % W;
          const y = Math.trunc(c / W);
          if (this.rock[c] || this.oil[c] || this.portal_at[c] >= 0 || nearVault(x, y, 36)) {
            ok = false;
            break;
          }
          for (const [pa, pb] of this.portals) {
            for (const o of [pa, pb]) {
              if (Game.manhattan(x, y, o % W, Math.trunc(o / W)) < 4) ok = false;
            }
          }
        }
        if (!ok) continue;

        for (let p = 0; p < oa.length; p++) {
          const a = this.idx(oa[p][0], oa[p][1]);
          const b = this.idx(ob[p][0], ob[p][1]);
          this.portal_at[a] = this.portals.length;
          this.portal_at[b] = this.portals.length;
          this.portals.push([a, b]);
          this.ore[a] = 0;
          this.ore[b] = 0;
        }
        break;
      }
    }

    // 8. concealed mines
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        if (canonical(x, y) && !this.rock[this.idx(x, y)] && !nearVault(x, y, 16) && rng.pct() < cfg.hazard_pct) {
          let clear = true;
          for (const [a, b] of this.orbit(x, y)) {
            const i = this.idx(a, b);
            if (this.oil[i] || this.portal_at[i] >= 0) clear = false;
          }
          if (clear) setOrbit(this.hazard, x, y, 1);
        }
      }
    }
    return true;
  }

  // ------------------------------------------------------------------ fog of war
  discMask(p: number, useSense: boolean): Uint8Array {
    const v = new Uint8Array(this.W * this.H);
    const mark = (x0: number, y0: number, r: number) => {
      for (let dy = -r; dy <= r; dy++) {
        for (let dx = -r; dx <= r; dx++) {
          if (Game.inRadius(dx, dy, r) && this.inb(x0 + dx, y0 + dy)) {
            v[this.idx(x0 + dx, y0 + dy)] = 1;
          }
        }
      }
    };
    mark(this.sites[p][0], this.sites[p][1], useSense ? this.sense(p, Cls.STANDARD) : this.vision(p, Cls.STANDARD));
    for (const r of this.rovers) {
      if (r.owner === p) {
        mark(r.x, r.y, useSense ? this.sense(p, r.cls) : this.vision(p, r.cls));
      }
    }
    return v;
  }

  visible(p: number): Uint8Array {
    return this.discMask(p, false);
  }

  sensed(p: number): Uint8Array {
    return this.discMask(p, true);
  }

  // ------------------------------------------------------------------ protocol: engine -> bot
  initText(p: number): string {
    const lines: string[] = [];
    lines.push(`INIT ${p} ${this.P} ${this.W} ${this.H} ${this.cfg.max_turns}`);
    lines.push(`CONFIG ${CONFIG_KEYS.length}`);
    for (const k of CONFIG_KEYS) lines.push(`${k} ${this.cfg[k]}`);
    lines.push(`VAULTS ${this.P}`);
    for (let q = 0; q < this.P; q++) lines.push(`${q} ${this.sites[q][0]} ${this.sites[q][1]}`);
    lines.push('END');
    return lines.join('\n') + '\n';
  }

  frame(p: number, consumeWarnings = true): string {
    const lines: string[] = [];
    lines.push(`TURN ${this.turn}`);
    lines.push(`PLAYERS ${this.P}`);
    for (let q = 0; q < this.P; q++) {
      lines.push(`${q} ${this.pl[q].bank} ${this.pl[q].eliminated ? 0 : 1} ${this.pl[q].lvl.join(' ')}`);
    }

    const vis = this.visible(p);
    const sen = this.sensed(p);
    const shown = this.rovers.filter(r => r.owner === p || vis[this.idx(r.x, r.y)] === 1);
    lines.push(`ROVERS ${shown.length}`);
    for (const r of shown) {
      lines.push(`${r.id} ${r.owner} ${r.x} ${r.y} ${r.hp} ${r.cargo} ${CLS_NAMES[r.cls]} ${r.stuck}`);
    }

    let m = 0;
    for (let i = 0; i < vis.length; i++) m += vis[i];
    lines.push(`CELLS ${m}`);
    for (let y = 0; y < this.H; y++) {
      for (let x = 0; x < this.W; x++) {
        const i = this.idx(x, y);
        if (!vis[i]) continue;
        const t = this.rock[i]
          ? '#'
          : this.portal_at[i] >= 0
            ? 'P'
            : this.hazard[i] && (sen[i] || this.pl[p].revealed[i])
              ? 'H'
              : this.oil[i]
                ? '~'
                : '.';
        lines.push(`${x} ${y} ${t} ${this.ore[i]} ${this.coins[i]}`);
      }
    }

    let kp = 0;
    for (let i = 0; i < this.pl[p].portal_known.length; i++) kp += this.pl[p].portal_known[i];
    lines.push(`PORTALS ${kp}`);
    for (let k = 0; k < this.portals.length; k++) {
      if (this.pl[p].portal_known[k]) {
        const [a, b] = this.portals[k];
        lines.push(`${a % this.W} ${Math.trunc(a / this.W)} ${b % this.W} ${Math.trunc(b / this.W)}`);
      }
    }

    lines.push(`WARNINGS ${this.pl[p].warnings.length}`);
    for (const w of this.pl[p].warnings) lines.push(w);
    if (consumeWarnings) this.pl[p].warnings = [];
    lines.push('END');
    return lines.join('\n') + '\n';
  }

  private warn(p: number, msg: string): void {
    const q = this.pl[p];
    if (q.warnings.length < 20) q.warnings.push(oneLine(msg));
    else if (q.warnings.length === 20) q.warnings.push('(further warnings this turn suppressed)');
  }

  // ------------------------------------------------------------------ protocol: bot -> engine
  parseCommands(p: number, body: string): TurnInput {
    const inp = createTurnInput();
    const mine = new Map<number, Rover>();
    for (const r of this.rovers) if (r.owner === p) mine.set(r.id, r);

    for (const rawCmd of body.split(';')) {
      const tokens = rawCmd.trim().split(/\s+/).filter(Boolean);
      if (tokens.length === 0) continue;
      const op = tokens[0];
      const bad = (why: string) => this.warn(p, `'${oneLine(rawCmd, 40)}': ${why}`);

      if (op === 'S') {
        const name = tokens[1] ?? '';
        const c = name === '' ? Cls.STANDARD : CLS_NAMES.indexOf(name as typeof CLS_NAMES[number]);
        if (c < 0) bad('unknown rover class (STANDARD, MINER, CARRIER or SCOUT)');
        else if (inp.spawn >= 0) bad('only one spawn per turn');
        else inp.spawn = c as Cls;
      } else if (op === 'U') {
        const name = tokens[1] ?? '';
        const u = UP_NAMES.indexOf(name as typeof UP_NAMES[number]);
        if (u < 0) bad('unknown upgrade');
        else if (inp.upgrade >= 0) bad('only one upgrade per turn');
        else inp.upgrade = u as Up;
      } else if (op === 'M' || op === 'X' || op === 'A' || op === 'T' || op === 'R') {
        if (tokens.length < 2 || !/^-?\d+$/.test(tokens[1])) {
          bad('missing rover id');
          continue;
        }
        const id = Number.parseInt(tokens[1], 10);
        if (!mine.has(id)) {
          bad('no such rover of yours');
          continue;
        }
        if (inp.acts.has(id)) {
          bad('rover already has an action this turn');
          continue;
        }
        const act: Action = { kind: op };
        if (op === 'M') {
          const d = tokens[2] ?? '';
          const dir = d.length === 1 ? DIRC.indexOf(d as typeof DIRC[number]) : -1;
          if (dir < 0) {
            bad('direction must be N, E, S or W');
            continue;
          }
          act.dir = dir;
        } else if (op === 'A') {
          if (tokens.length < 3 || !/^-?\d+$/.test(tokens[2])) {
            bad('missing target id');
            continue;
          }
          act.target = Number.parseInt(tokens[2], 10);
        } else if (op === 'T') {
          if (tokens.length < 3 || !/^-?\d+$/.test(tokens[2])) {
            bad('missing target id');
            continue;
          }
          act.target = Number.parseInt(tokens[2], 10);
          if (tokens.length < 4) {
            act.amount = -1;
          } else {
            if (!/^-?\d+$/.test(tokens[3])) {
              act.amount = -1;
            } else {
              const amt = Number.parseInt(tokens[3], 10);
              if (amt <= 0) {
                bad('amount must be positive');
                continue;
              }
              act.amount = amt;
            }
          }
        }
        inp.acts.set(id, act);
      } else {
        bad('unknown command');
      }
    }
    return inp;
  }

  // ------------------------------------------------------------------ turn resolution
  private killDead(cause: string): void {
    const keep: Rover[] = [];
    for (const r of this.rovers) {
      if (r.hp > 0) {
        keep.push(r);
        continue;
      }
      this.coins[this.idx(r.x, r.y)] += r.cargo + Math.trunc((this.cls(r.cls).cost * this.cfg.salvage_pct) / 100);
      this.pl[r.owner].lost++;
      this.events.push(['die', r.id, cause]);
    }
    this.rovers = keep;
  }

  step(inputs: TurnInput[]): void {
    const P = this.P;
    const W = this.W;
    const H = this.H;
    const cfg = this.cfg;

    // 1. upgrades
    for (let p = 0; p < P; p++) {
      const u = inputs[p].upgrade;
      if (u === -1) continue;
      const lv = this.pl[p].lvl[u];
      if (lv >= cfg.max_level) {
        this.warn(p, `U ${UP_NAMES[u]}: already max level`);
        continue;
      }
      const cost = upgradeCost(cfg, lv + 1);
      if (this.pl[p].bank < cost) {
        this.warn(p, `U ${UP_NAMES[u]}: costs ${cost}`);
        continue;
      }
      this.pl[p].bank -= cost;
      this.pl[p].lvl[u]++;
      if (u === Up.ARMOR) {
        for (const r of this.rovers) {
          if (r.owner === p) r.hp += Math.trunc((cfg.up_hp * this.cls(r.cls).hp) / 100);
        }
      }
      this.events.push(['up', p, UP_NAMES[u], lv + 1]);
    }

    let at = new Map<number, number>();
    const reindex = () => {
      at = new Map<number, number>();
      for (let i = 0; i < this.rovers.length; i++) at.set(this.rovers[i].id, i);
    };
    const actOf = (r: Rover): Action | undefined => inputs[r.owner].acts.get(r.id);

    // 2. attacks (simultaneous, from start-of-turn positions)
    reindex();
    {
      const dmg = new Int32Array(this.rovers.length);
      const hitters: number[][] = Array.from({ length: this.rovers.length }, () => []);
      for (const r of this.rovers) {
        const a = actOf(r);
        if (!a || a.kind !== 'A' || a.target === undefined) continue;
        const ti = at.get(a.target);
        if (ti === undefined) {
          this.warn(r.owner, `A ${r.id}: target not found`);
          continue;
        }
        const t = this.rovers[ti];
        if (t.owner === r.owner) {
          this.warn(r.owner, `A ${r.id}: can't attack own rover`);
          continue;
        }
        if (Game.manhattan(r.x, r.y, t.x, t.y) > cfg.attack_range) {
          this.warn(r.owner, `A ${r.id}: target out of range`);
          continue;
        }
        dmg[ti] += this.attackDmg(r.owner, r.cls);
        hitters[ti].push(r.owner);
        this.events.push(['atk', r.id, t.id]);
      }
      for (let i = 0; i < this.rovers.length; i++) {
        const wasAlive = this.rovers[i].hp > 0;
        this.rovers[i].hp -= dmg[i];
        if (wasAlive && this.rovers[i].hp <= 0) {
          const uniq = Array.from(new Set(hitters[i])).sort((a, b) => a - b);
          const bounty = Math.trunc(Math.trunc((this.cls(this.rovers[i].cls).cost * cfg.bounty_pct) / 100) / uniq.length);
          for (const k of uniq) {
            this.pl[k].kills++;
            this.pl[k].bank += bounty;
          }
        }
      }
      this.killDead('combat');
    }

    // 3. movement
    reindex();
    const n = this.rovers.length;
    const tx = new Int32Array(n);
    const ty = new Int32Array(n);
    const moving = new Uint8Array(n);

    for (let i = 0; i < n; i++) {
      const r = this.rovers[i];
      tx[i] = r.x;
      ty[i] = r.y;
      const wasStuck = r.stuck;
      r.stuck = 0;
      const a = actOf(r);
      if (!a || a.kind !== 'M' || a.dir === undefined) continue;
      if (wasStuck) {
        this.warn(r.owner, `M ${r.id}: stuck in oil this turn`);
        continue;
      }
      const nx = r.x + DX[a.dir];
      const ny = r.y + DY[a.dir];
      if (!this.inb(nx, ny)) {
        this.warn(r.owner, `M ${r.id}: off the map`);
        continue;
      }
      if (this.rock[this.idx(nx, ny)]) {
        this.warn(r.owner, `M ${r.id}: blocked by rock`);
        continue;
      }
      tx[i] = nx;
      ty[i] = ny;
      moving[i] = 1;
    }

    const startOcc = new Int32Array(W * H).fill(-1);
    for (let i = 0; i < n; i++) startOcc[this.idx(this.rovers[i].x, this.rovers[i].y)] = i;
    for (let changed = true; changed; ) {
      changed = false;
      const claims = new Int32Array(W * H);
      for (let i = 0; i < n; i++) claims[this.idx(tx[i], ty[i])]++;
      for (let i = 0; i < n; i++) {
        if (!moving[i]) continue;
        let bounce = claims[this.idx(tx[i], ty[i])] > 1;
        const j = startOcc[this.idx(tx[i], ty[i])];
        if (!bounce && j >= 0 && j !== i && moving[j] && tx[j] === this.rovers[i].x && ty[j] === this.rovers[i].y) {
          bounce = true;
        }
        if (bounce) {
          tx[i] = this.rovers[i].x;
          ty[i] = this.rovers[i].y;
          moving[i] = 0;
          changed = true;
        }
      }
    }
    for (let i = 0; i < n; i++) {
      this.rovers[i].x = tx[i];
      this.rovers[i].y = ty[i];
    }

    // 3b. portals
    {
      const occ = new Uint8Array(W * H);
      for (const r of this.rovers) occ[this.idx(r.x, r.y)] = 1;
      for (let i = 0; i < n; i++) {
        const r = this.rovers[i];
        const c = this.idx(r.x, r.y);
        if (!moving[i] || this.portal_at[c] < 0) continue;
        const d = this.partner(c);
        if (occ[d]) {
          this.warn(r.owner, `M ${r.id}: portal exit is blocked`);
          continue;
        }
        occ[c] = 0;
        occ[d] = 1;
        r.x = d % W;
        r.y = Math.trunc(d / W);
        this.pl[r.owner].portal_known[this.portal_at[c]] = 1;
        this.events.push(['warp', r.id, c, d]);
      }
    }

    // 3c. oil
    for (let i = 0; i < n; i++) {
      if (moving[i] && this.oil[this.idx(this.rovers[i].x, this.rovers[i].y)]) {
        this.rovers[i].stuck = 1;
      }
    }

    // 4. concealed mines
    for (let i = 0; i < n; i++) {
      if (!moving[i]) continue;
      const r = this.rovers[i];
      const c = this.idx(r.x, r.y);
      if (!this.hazard[c]) continue;
      r.hp -= cfg.hazard_damage;
      this.hazard[c] = 0;
      this.events.push(['haz', r.id, r.x, r.y]);
    }
    this.killDead('hazard');

    // 5. coins
    for (const r of this.rovers) {
      const c = this.idx(r.x, r.y);
      const room = this.cargoCap(r.owner, r.cls) - r.cargo;
      const g = Math.min(this.coins[c], room);
      if (g <= 0) continue;
      this.coins[c] -= g;
      r.cargo += g;
      this.pl[r.owner].picked += g;
      this.events.push(['pick', r.id, g]);
    }

    // 6. mining and scans
    for (const r of this.rovers) {
      const a = actOf(r);
      if (!a) continue;
      if (a.kind === 'X') {
        const c = this.idx(r.x, r.y);
        const room = this.cargoCap(r.owner, r.cls) - r.cargo;
        const rate = this.mineRate(r.owner, r.cls);
        const g = Math.min(rate, this.ore[c], room);
        if (rate <= 0) {
          this.warn(r.owner, `X ${r.id}: ${CLS_NAMES[r.cls]} rovers can't mine`);
          continue;
        }
        if (g <= 0) {
          this.warn(r.owner, `X ${r.id}${room <= 0 ? ': cargo full' : ': no ore here'}`);
          continue;
        }
        r.cargo += g;
        this.ore[c] -= g;
        this.pl[r.owner].mined += g;
      } else if (a.kind === 'R') {
        const q = this.pl[r.owner];
        if (q.bank < cfg.scan_cost) {
          this.warn(r.owner, `R ${r.id}: scan costs ${cfg.scan_cost}`);
          continue;
        }
        q.bank -= cfg.scan_cost;
        q.scans++;
        const s = cfg.scan_radius;
        for (let dy = -s; dy <= s; dy++) {
          for (let dx = -s; dx <= s; dx++) {
            if (Game.inRadius(dx, dy, s) && this.inb(r.x + dx, r.y + dy)) {
              const ci = this.idx(r.x + dx, r.y + dy);
              if (this.hazard[ci]) q.revealed[ci] = 1;
            }
          }
        }
        this.events.push(['scan', r.id, r.owner]);
      }
    }

    // 7. transfers (ascending giver id)
    reindex();
    {
      const order: number[] = [];
      for (let i = 0; i < this.rovers.length; i++) {
        const a = actOf(this.rovers[i]);
        if (a && a.kind === 'T') order.push(i);
      }
      order.sort((a, b) => this.rovers[a].id - this.rovers[b].id);
      for (const i of order) {
        const r = this.rovers[i];
        const a = actOf(r)!;
        const ti = a.target !== undefined ? at.get(a.target) : undefined;
        if (ti === undefined || this.rovers[ti].owner !== r.owner || a.target === r.id) {
          this.warn(r.owner, `T ${r.id}: target must be another of your rovers`);
          continue;
        }
        const t = this.rovers[ti];
        if (Game.manhattan(r.x, r.y, t.x, t.y) > cfg.transfer_range) {
          this.warn(r.owner, `T ${r.id}: target out of range`);
          continue;
        }
        const want = a.amount === undefined || a.amount < 0 ? r.cargo : Math.min(a.amount, r.cargo);
        const g = Math.min(want, this.cargoCap(t.owner, t.cls) - t.cargo);
        if (g <= 0) {
          this.warn(r.owner, `T ${r.id}${r.cargo <= 0 ? ': nothing to give' : ': target is full'}`);
          continue;
        }
        r.cargo -= g;
        t.cargo += g;
        this.pl[r.owner].transferred += g;
        this.events.push(['xfer', r.id, t.id, g]);
      }
    }

    // 8. vault turrets
    for (let q = 0; q < P; q++) {
      if (this.pl[q].eliminated) continue;
      for (const r of this.rovers) {
        if (r.owner !== q && Game.manhattan(r.x, r.y, this.sites[q][0], this.sites[q][1]) <= cfg.turret_range) {
          r.hp -= cfg.turret_damage;
          this.events.push(['turret', q, r.id]);
        }
      }
    }
    this.killDead('turret');

    // 9. deposits, then raids
    for (const r of this.rovers) {
      const [vx, vy] = this.sites[r.owner];
      if (r.cargo > 0 && Game.manhattan(r.x, r.y, vx, vy) <= cfg.deposit_range) {
        this.pl[r.owner].bank += r.cargo;
        this.pl[r.owner].deposited += r.cargo;
        this.events.push(['dep', r.id, r.cargo]);
        r.cargo = 0;
      }
    }
    for (const r of this.rovers) {
      for (let q = 0; q < P; q++) {
        if (q === r.owner || this.sites[q][0] !== r.x || this.sites[q][1] !== r.y) continue;
        const take = Math.min(cfg.raid_rate, this.pl[q].bank, this.cargoCap(r.owner, r.cls) - r.cargo);
        if (take <= 0) continue;
        this.pl[q].bank -= take;
        this.pl[q].raided_from += take;
        r.cargo += take;
        this.pl[r.owner].raided += take;
        this.events.push(['raid', r.id, q, take]);
      }
    }

    // 10. spawns
    for (let p = 0; p < P; p++) {
      const c = inputs[p].spawn;
      if (c === -1) continue;
      const [vx, vy] = this.sites[p];
      const occupied = this.rovers.some(r => r.x === vx && r.y === vy);
      if (occupied) {
        this.warn(p, 'S: vault tile is occupied');
        continue;
      }
      if (this.roverCount(p) >= cfg.max_rovers) {
        this.warn(p, 'S: rover limit reached');
        continue;
      }
      const cost = this.cls(c).cost;
      if (this.pl[p].bank < cost) {
        this.warn(p, `S ${CLS_NAMES[c]}: costs ${cost}`);
        continue;
      }
      this.pl[p].bank -= cost;
      this.pl[p].spawned++;
      this.pl[p].spawned_cls[c]++;
      const id = this.next_id++;
      this.rovers.push({ id, owner: p, x: vx, y: vy, hp: this.maxHp(p, c), cargo: 0, cls: c, stuck: 0 });
      this.events.push(['spawn', id, p, CLS_NAMES[c]]);
    }

    // 11. wipe-out check
    if (P >= 2) {
      for (let p = 0; p < P; p++) {
        if (!this.pl[p].eliminated && this.roverCount(p) === 0 && this.pl[p].bank < this.minSpawnCost()) {
          this.eliminate(p, "wiped out: no rovers and can't afford a new one");
        }
      }
    }
  }

  advanceTurn(inputs: TurnInput[]): ReplayTurn {
    this.turn++;
    this.step(inputs);
    return this.recordTurn();
  }

  eliminate(p: number, reason: string): void {
    if (this.pl[p].eliminated) return;
    this.pl[p].eliminated = true;
    this.pl[p].elim_turn = this.turn;
    this.pl[p].elim_reason = oneLine(reason);
    this.events.push(['elim', p, this.pl[p].elim_reason]);
  }

  // ------------------------------------------------------------------ ranking
  ranks(): number[] {
    const key = (p: number): [number, number, number, number, number] => [
      this.pl[p].eliminated ? 0 : 1,
      this.pl[p].eliminated ? this.pl[p].elim_turn : Number.MAX_SAFE_INTEGER,
      this.pl[p].bank,
      this.pl[p].deposited,
      this.roverCount(p),
    ];
    const gt = (a: number[], b: number[]) => {
      for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) return a[i] > b[i];
      }
      return false;
    };
    const rk = new Array(this.P).fill(1);
    for (let p = 0; p < this.P; p++) {
      for (let q = 0; q < this.P; q++) {
        if (gt(key(q), key(p))) rk[p]++;
      }
    }
    return rk;
  }

  // ------------------------------------------------------------------ replay
  private static diffArr(now: Int32Array, prev: Int32Array): [number, number][] {
    const out: [number, number][] = [];
    for (let i = 0; i < now.length; i++) {
      if (now[i] !== prev[i]) out.push([i, now[i]]);
    }
    prev.set(now);
    return out;
  }

  recordTurn(): ReplayTurn {
    const rt: ReplayTurn = {
      t: this.turn,
      rovers: this.rovers.map(r => [r.id, r.owner, r.x, r.y, r.hp, r.cargo, r.cls, r.stuck]),
      banks: this.pl.map(p => p.bank),
      levels: this.pl.map(p => [...p.lvl]),
      alive: this.pl.map(p => (p.eliminated ? 0 : 1)),
      ore: Game.diffArr(this.ore, this.ore_prev),
      coins: Game.diffArr(this.coins, this.coins_prev),
      events: this.events.splice(0, this.events.length),
    };
    this.replay_turns.push(rt);
    return rt;
  }

  result(): MatchResult {
    const rk = this.ranks();
    let winner = -1;
    let firsts = 0;
    for (let p = 0; p < this.P; p++) {
      if (rk[p] === 1) {
        winner = p;
        firsts++;
      }
    }
    if (firsts !== 1) winner = -1;
    return {
      seed: this.seed,
      turns_played: this.turn,
      winner,
      players: this.pl.map((q, p) => ({
        index: p,
        name: q.name,
        rank: rk[p],
        score: q.bank,
        eliminated: q.eliminated,
        reason: q.elim_reason,
        timeouts: q.timeouts,
        max_ms: q.think_ms_max,
        avg_ms: q.answers ? Math.trunc(q.think_ms_total / q.answers) : 0,
        rovers: this.roverCount(p),
        mined: q.mined,
        deposited: q.deposited,
        raided: q.raided,
        raided_from: q.raided_from,
        picked: q.picked,
        transferred: q.transferred,
        kills: q.kills,
        lost: q.lost,
        spawned: q.spawned,
        scans: q.scans,
        spawned_by_class: [...q.spawned_cls],
        levels: [...q.lvl],
      })),
    };
  }

  replayData(): ReplayData {
    let rockStr = '';
    for (let i = 0; i < this.rock.length; i++) rockStr += this.rock[i] ? '1' : '0';
    const oilCells: number[] = [];
    for (let i = 0; i < this.oil.length; i++) if (this.oil[i]) oilCells.push(i);
    return {
      format: 'code-conquest-replay',
      version: 2,
      seed: this.seed,
      width: this.W,
      height: this.H,
      num_players: this.P,
      players: this.pl.map(p => p.name),
      classes: [...CLS_NAMES],
      config: { ...this.cfg },
      rock: rockStr,
      oil: oilCells,
      portals: this.portals.map(([a, b]) => [a, b]),
      hazards: [...this.initial_hazards],
      vaults: this.sites.map(([x, y]) => [x, y]),
      ore: [...this.initial_ore],
      turns: this.replay_turns,
      result: this.result(),
    };
  }
}
