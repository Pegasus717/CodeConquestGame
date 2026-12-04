import type { ClassName, DirChar, UpgradeName } from '../engine/types.ts';
import type { BotDriver, BotTurnResult } from './botInterface.ts';
import { parseInitBlock, parseTurnBlock, type ParsedInit, type ParsedRover, type ParsedTurn } from './protocolParser.ts';

export type BuiltinBotId = 'starter' | 'pipeline' | 'raider' | 'hunter';

export interface BuiltinBotInfo {
  id: BuiltinBotId;
  name: string;
  tagline: string;
  difficulty: 'Beginner' | 'Intermediate' | 'Aggressive' | 'Tactical';
}

export const BUILTIN_BOTS: BuiltinBotInfo[] = [
  {
    id: 'starter',
    name: 'Starter Bot (Python Port)',
    tagline: 'Mixed cycle (Miner/Carrier/Standard/Scout), basic coin pickup & scans.',
    difficulty: 'Beginner',
  },
  {
    id: 'pipeline',
    name: 'Eco Pipeline',
    tagline: 'Miner + Carrier logistics, DRILL & CARGO upgrades, early deposit discipline.',
    difficulty: 'Intermediate',
  },
  {
    id: 'raider',
    name: 'Vault Raider',
    tagline: 'Rushes Carriers & Standards onto your vault to spawn-lock & steal 25 ore/turn.',
    difficulty: 'Aggressive',
  },
  {
    id: 'hunter',
    name: 'Bounty Hunter',
    tagline: 'WEAPON/ARMOR Standard squads that hunt miners & loaded carriers for 60% bounties.',
    difficulty: 'Tactical',
  },
];

const DIRS: [DirChar, number, number][] = [
  ['N', 0, -1],
  ['E', 1, 0],
  ['S', 0, 1],
  ['W', -1, 0],
];

const keyOf = (x: number, y: number) => `${x},${y}`;
const dist = (ax: number, ay: number, bx: number, by: number) => Math.abs(ax - bx) + Math.abs(ay - by);

abstract class BaseMemoryBot implements BotDriver {
  abstract id: string;
  abstract name: string;

  protected meta!: ParsedInit;
  protected home!: [number, number];
  protected tile = new Map<string, '.' | '#' | '~' | 'P' | 'H'>();
  protected ore = new Map<string, number>();
  protected coins = new Map<string, number>();
  protected portals = new Map<string, [number, number]>();
  protected lastKnownEnemyPos = new Map<number, [number, number]>();
  protected spawned = 0;
  protected lastScan = -99;

  async init(initText: string): Promise<{ ok: boolean }> {
    this.meta = parseInitBlock(initText);
    this.home = this.meta.vaults.get(this.meta.me)!;
    this.tile.clear();
    this.ore.clear();
    this.coins.clear();
    this.portals.clear();
    this.lastKnownEnemyPos.clear();
    this.spawned = 0;
    this.lastScan = -99;
    return { ok: true };
  }

  async decide(frameText: string, turn: number): Promise<BotTurnResult> {
    const t0 = performance.now();
    const state = parseTurnBlock(frameText);
    for (const c of state.cells) {
      const k = keyOf(c.x, c.y);
      this.tile.set(k, c.type);
      this.ore.set(k, c.ore);
      this.coins.set(k, c.coins);
    }
    for (const [ax, ay, bx, by] of state.portals) {
      this.portals.set(keyOf(ax, ay), [bx, by]);
      this.portals.set(keyOf(bx, by), [ax, ay]);
    }
    const cmds = this.think(state);
    return {
      commandLine: `${turn};${cmds.join(';')}`,
      thinkMs: Math.max(1, Math.round(performance.now() - t0)),
      stderr: state.warnings.map(w => `[warning] ${w}`),
    };
  }

  dispose(): void {}

  protected abstract think(state: ParsedTurn): string[];

  protected meInfo(state: ParsedTurn) {
    return state.players.get(this.meta.me)!;
  }

  protected level(state: ParsedTurn, u: UpgradeName): number {
    return this.meInfo(state).levels[u] ?? 0;
  }

  protected stat(cls: ClassName, key: 'hp' | 'cargo' | 'mine' | 'attack' | 'vision' | 'sense'): number {
    if (cls === 'STANDARD') {
      return key === 'vision' || key === 'sense' ? 0 : 100;
    }
    return this.meta.cfg[`${cls.toLowerCase()}_${key}`];
  }

  protected cost(cls: ClassName): number {
    if (cls === 'STANDARD') return this.meta.cfg.spawn_cost;
    return this.meta.cfg[`${cls.toLowerCase()}_cost`];
  }

  protected upgradeCost(nextLevel: number): number {
    if (nextLevel === 1) return this.meta.cfg.up_cost_1;
    if (nextLevel === 2) return this.meta.cfg.up_cost_2;
    return this.meta.cfg.up_cost_3;
  }

  protected cargoCap(state: ParsedTurn, r: ParsedRover): number {
    return Math.trunc(
      ((this.meta.cfg.base_cargo + this.meta.cfg.up_cargo * this.level(state, 'CARGO')) * this.stat(r.cls, 'cargo')) / 100,
    );
  }

  protected attackDmg(state: ParsedTurn, r: ParsedRover): number {
    return Math.trunc(
      ((this.meta.cfg.base_attack + this.meta.cfg.up_attack * this.level(state, 'WEAPON')) * this.stat(r.cls, 'attack')) / 100,
    );
  }

  protected passable(x: number, y: number, blocked: Set<string>, avoidOil = false): boolean {
    if (x < 0 || y < 0 || x >= this.meta.width || y >= this.meta.height) return false;
    const k = keyOf(x, y);
    if (blocked.has(k)) return false;
    const t = this.tile.get(k) ?? '.';
    if (t === '#' || t === 'H') return false;
    if (avoidOil && t === '~') return false;
    return true;
  }

  protected bfsStep(
    sx: number,
    sy: number,
    isGoal: (x: number, y: number) => boolean,
    blocked: Set<string>,
    avoidOil = false,
  ): DirChar | null {
    if (isGoal(sx, sy)) return null;
    const seen = new Map<string, DirChar>();
    const queue: [number, number][] = [[sx, sy]];
    seen.set(keyOf(sx, sy), 'N');
    let head = 0;
    while (head < queue.length) {
      const [cx, cy] = queue[head++];
      const curKey = keyOf(cx, cy);
      for (const [d, dx, dy] of DIRS) {
        const nx = cx + dx;
        const ny = cy + dy;
        const nk = keyOf(nx, ny);
        if (seen.has(nk) || !this.passable(nx, ny, blocked, avoidOil)) continue;
        const firstDir = cx === sx && cy === sy ? d : seen.get(curKey)!;
        if (isGoal(nx, ny)) return firstDir;
        seen.set(nk, firstDir);
        queue.push([nx, ny]);
      }
    }
    return null;
  }

  protected enemyVaults(): [number, number][] {
    const out: [number, number][] = [];
    for (const [p, v] of this.meta.vaults.entries()) {
      if (p !== this.meta.me) out.push(v);
    }
    return out;
  }
}

// 1. Faithful port of starter_bots/python/bot.py
class StarterBot extends BaseMemoryBot {
  id = 'starter';
  name = 'Starter Bot (Python Port)';
  private cycle: ClassName[] = ['MINER', 'CARRIER', 'STANDARD', 'MINER', 'SCOUT', 'STANDARD'];

  protected think(state: ParsedTurn): string[] {
    const cmds: string[] = [];
    const mine = state.rovers.filter(r => r.owner === this.meta.me);
    const enemies = state.rovers.filter(r => r.owner !== this.meta.me);
    let bank = this.meInfo(state).bank;

    const want = this.cycle[this.spawned % this.cycle.length];
    if (bank >= this.cost(want) && mine.length < this.meta.cfg.max_rovers) {
      cmds.push(`S ${want}`);
      bank -= this.cost(want);
      this.spawned++;
    }

    const drillLv = this.level(state, 'DRILL');
    if (drillLv < this.meta.cfg.max_level && bank >= 2 * this.upgradeCost(drillLv + 1)) {
      cmds.push('U DRILL');
    }

    const claimed = new Set(state.rovers.map(r => keyOf(r.x, r.y)));
    const nearHome = (x: number, y: number) => dist(x, y, this.home[0], this.home[1]) <= this.meta.cfg.deposit_range;
    const carriers = mine.filter(r => r.cls === 'CARRIER' && r.cargo < Math.trunc((this.cargoCap(state, r) * 2) / 3));

    const go = (r: ParsedRover, goal: (x: number, y: number) => boolean): boolean => {
      if (r.stuck) return false;
      const pk = keyOf(r.x, r.y);
      const blocked = new Set(claimed);
      blocked.delete(pk);
      const d = this.bfsStep(r.x, r.y, goal, blocked);
      if (!d) return false;
      const [, dx, dy] = DIRS.find(x => x[0] === d)!;
      claimed.delete(pk);
      claimed.add(keyOf(r.x + dx, r.y + dy));
      cmds.push(`M ${r.id} ${d}`);
      return true;
    };

    for (const r of mine) {
      const room = this.cargoCap(state, r) - r.cargo;
      const target = enemies.find(e => dist(e.x, e.y, r.x, r.y) <= this.meta.cfg.attack_range);
      if (target && r.cls === 'STANDARD') {
        cmds.push(`A ${r.id} ${target.id}`);
        continue;
      }

      let hasNearbyCoin = false;
      for (const [ck, cv] of this.coins.entries()) {
        if (cv > 0) {
          const [cx, cy] = ck.split(',').map(Number);
          if (dist(cx, cy, r.x, r.y) <= 6) {
            hasNearbyCoin = true;
            break;
          }
        }
      }
      if (
        room > 0 &&
        hasNearbyCoin &&
        go(r, (x, y) => (this.coins.get(keyOf(x, y)) ?? 0) > 0 && (!claimed.has(keyOf(x, y)) || (x === r.x && y === r.y)))
      ) {
        continue;
      }

      if (r.cls === 'SCOUT') {
        if (state.turn - this.lastScan >= 20 && bank >= this.meta.cfg.scan_cost + 100) {
          cmds.push(`R ${r.id}`);
          bank -= this.meta.cfg.scan_cost;
          this.lastScan = state.turn;
          continue;
        }
        go(r, (x, y) => DIRS.some(([, dx, dy]) => !this.tile.has(keyOf(x + dx, y + dy))));
        continue;
      }

      if (r.cls === 'CARRIER') {
        if (r.cargo >= Math.trunc((this.cargoCap(state, r) * 2) / 3)) {
          go(r, nearHome);
        } else {
          const miners = mine.filter(m => m.cls === 'MINER' && m.cargo > 0);
          go(r, (x, y) => miners.some(m => dist(x, y, m.x, m.y) <= this.meta.cfg.transfer_range));
        }
        continue;
      }

      if (r.cargo > 0 && r.cls === 'MINER') {
        const buddy = carriers.find(
          c => dist(c.x, c.y, r.x, r.y) <= this.meta.cfg.transfer_range && this.cargoCap(state, c) > c.cargo,
        );
        if (buddy) {
          cmds.push(`T ${r.id} ${buddy.id}`);
          continue;
        }
      }

      if (room <= 0) {
        go(r, nearHome);
      } else if ((this.ore.get(keyOf(r.x, r.y)) ?? 0) > 0) {
        cmds.push(`X ${r.id}`);
      } else {
        go(r, (x, y) => (this.ore.get(keyOf(x, y)) ?? 0) > 0 && !claimed.has(keyOf(x, y)) && this.tile.get(keyOf(x, y)) !== '~');
      }
    }
    return cmds;
  }
}

// 2. Eco Pipeline Bot
class EcoPipelineBot extends BaseMemoryBot {
  id = 'pipeline';
  name = 'Eco Pipeline';

  protected think(state: ParsedTurn): string[] {
    const cmds: string[] = [];
    const mine = state.rovers.filter(r => r.owner === this.meta.me);
    const enemies = state.rovers.filter(r => r.owner !== this.meta.me);
    let bank = this.meInfo(state).bank;
    const turnsLeft = this.meta.maxTurns - state.turn;

    // Upgrade DRILL lv1 -> CARGO lv1 -> DRILL lv2
    const drillLv = this.level(state, 'DRILL');
    const cargoLv = this.level(state, 'CARGO');
    if (drillLv < 2 && mine.length >= 4 && bank >= this.upgradeCost(drillLv + 1) + 75) {
      cmds.push('U DRILL');
      bank -= this.upgradeCost(drillLv + 1);
    } else if (cargoLv < 2 && mine.length >= 6 && bank >= this.upgradeCost(cargoLv + 1) + 75) {
      cmds.push('U CARGO');
      bank -= this.upgradeCost(cargoLv + 1);
    }

    const counts = { MINER: 0, CARRIER: 0, STANDARD: 0, SCOUT: 0 };
    for (const r of mine) counts[r.cls]++;

    let want: ClassName = 'MINER';
    if (counts.SCOUT === 0 && mine.length >= 3) want = 'SCOUT';
    else if (counts.CARRIER * 2 < counts.MINER + 1) want = 'CARRIER';
    else if (counts.STANDARD * 3 < counts.MINER) want = 'STANDARD';

    const vaultFree = !state.rovers.some(r => r.x === this.home[0] && r.y === this.home[1]);
    if (vaultFree && bank >= this.cost(want) && mine.length < Math.min(18, this.meta.cfg.max_rovers) && turnsLeft > 15) {
      cmds.push(`S ${want}`);
      bank -= this.cost(want);
    }

    const claimed = new Set(state.rovers.map(r => keyOf(r.x, r.y)));
    const nearHome = (x: number, y: number) => dist(x, y, this.home[0], this.home[1]) <= this.meta.cfg.deposit_range;
    const stayingCarriers = new Set<number>();

    const go = (r: ParsedRover, goal: (x: number, y: number) => boolean, avoidOil = true): boolean => {
      if (r.stuck) return false;
      const pk = keyOf(r.x, r.y);
      const blocked = new Set(claimed);
      blocked.delete(pk);
      let d = this.bfsStep(r.x, r.y, goal, blocked, avoidOil);
      if (!d && avoidOil) d = this.bfsStep(r.x, r.y, goal, blocked, false);
      if (!d) return false;
      const [, dx, dy] = DIRS.find(x => x[0] === d)!;
      claimed.delete(pk);
      claimed.add(keyOf(r.x + dx, r.y + dy));
      cmds.push(`M ${r.id} ${d}`);
      return true;
    };

    // Decide carriers first so we know which ones stay put to receive transfers
    const carriers = mine.filter(r => r.cls === 'CARRIER');
    const miners = mine.filter(r => r.cls === 'MINER');

    for (const r of carriers) {
      const cap = this.cargoCap(state, r);
      const dHome = dist(r.x, r.y, this.home[0], this.home[1]);
      if ((r.cargo > 0 && turnsLeft <= dHome + 3) || r.cargo >= Math.trunc(cap * 0.72)) {
        go(r, nearHome);
      } else {
        const adjLoaded = miners.some(m => m.cargo >= 20 && dist(m.x, m.y, r.x, r.y) <= this.meta.cfg.transfer_range);
        if (adjLoaded) {
          stayingCarriers.add(r.id);
        } else {
          go(r, (x, y) => miners.some(m => m.cargo > 0 && dist(x, y, m.x, m.y) <= this.meta.cfg.transfer_range));
        }
      }
    }

    for (const r of mine) {
      if (r.cls === 'CARRIER') continue;
      const cap = this.cargoCap(state, r);
      const dHome = dist(r.x, r.y, this.home[0], this.home[1]);

      const adjEnemy = enemies.find(e => dist(e.x, e.y, r.x, r.y) <= this.meta.cfg.attack_range);
      if (adjEnemy && (r.cls === 'STANDARD' || adjEnemy.hp <= this.attackDmg(state, r))) {
        cmds.push(`A ${r.id} ${adjEnemy.id}`);
        continue;
      }

      if (r.cargo > 0 && turnsLeft <= dHome + 3) {
        go(r, nearHome);
        continue;
      }

      if (r.cls === 'SCOUT') {
        if (state.turn - this.lastScan >= 18 && bank >= this.meta.cfg.scan_cost + 80) {
          cmds.push(`R ${r.id}`);
          bank -= this.meta.cfg.scan_cost;
          this.lastScan = state.turn;
          continue;
        }
        go(r, (x, y) => DIRS.some(([, dx, dy]) => !this.tile.has(keyOf(x + dx, y + dy))));
        continue;
      }

      if (r.cls === 'MINER') {
        if (r.cargo > 0) {
          const recv = carriers.find(
            c =>
              stayingCarriers.has(c.id) &&
              dist(c.x, c.y, r.x, r.y) <= this.meta.cfg.transfer_range &&
              this.cargoCap(state, c) > c.cargo,
          );
          if (recv) {
            cmds.push(`T ${r.id} ${recv.id}`);
            continue;
          }
        }
        if (r.cargo >= cap) {
          go(r, nearHome);
        } else if ((this.ore.get(keyOf(r.x, r.y)) ?? 0) > 0) {
          cmds.push(`X ${r.id}`);
        } else {
          go(r, (x, y) => (this.ore.get(keyOf(x, y)) ?? 0) >= 20 && !claimed.has(keyOf(x, y)));
        }
        continue;
      }

      // STANDARD: guard home / grab coins / mine fallback
      const threat = enemies.find(e => dist(e.x, e.y, this.home[0], this.home[1]) <= 6);
      if (threat) {
        go(r, (x, y) => dist(x, y, threat.x, threat.y) <= 1, false);
      } else if (r.cargo >= cap) {
        go(r, nearHome);
      } else if ((this.ore.get(keyOf(r.x, r.y)) ?? 0) > 0) {
        cmds.push(`X ${r.id}`);
      } else {
        go(r, (x, y) => (this.ore.get(keyOf(x, y)) ?? 0) > 0 && !claimed.has(keyOf(x, y)));
      }
    }
    return cmds;
  }
}

// 3. Vault Raider Bot (exploits S03 spawn-lock + K6 raid_rate=25)
class VaultRaiderBot extends BaseMemoryBot {
  id = 'raider';
  name = 'Vault Raider';

  protected think(state: ParsedTurn): string[] {
    const cmds: string[] = [];
    const mine = state.rovers.filter(r => r.owner === this.meta.me);
    const enemies = state.rovers.filter(r => r.owner !== this.meta.me);
    const ev = this.enemyVaults()[0] ?? [this.meta.width - 1 - this.home[0], this.meta.height - 1 - this.home[1]];
    let bank = this.meInfo(state).bank;

    const counts = { MINER: 0, CARRIER: 0, STANDARD: 0, SCOUT: 0 };
    for (const r of mine) counts[r.cls]++;

    let want: ClassName = 'CARRIER';
    if (counts.MINER < 2 && mine.length >= 2) want = 'MINER';
    else if (counts.STANDARD < 2) want = 'STANDARD';

    const vaultFree = !state.rovers.some(r => r.x === this.home[0] && r.y === this.home[1]);
    if (vaultFree && bank >= this.cost(want) && mine.length < 14) {
      cmds.push(`S ${want}`);
      bank -= this.cost(want);
    }

    const armorLv = this.level(state, 'ARMOR');
    if (armorLv < 2 && bank >= this.upgradeCost(armorLv + 1) + 75) {
      cmds.push('U ARMOR');
    }

    const claimed = new Set(state.rovers.map(r => keyOf(r.x, r.y)));
    const nearHome = (x: number, y: number) => dist(x, y, this.home[0], this.home[1]) <= this.meta.cfg.deposit_range;

    const go = (r: ParsedRover, goal: (x: number, y: number) => boolean): boolean => {
      if (r.stuck) return false;
      const pk = keyOf(r.x, r.y);
      const blocked = new Set(claimed);
      blocked.delete(pk);
      const d = this.bfsStep(r.x, r.y, goal, blocked, false);
      if (!d) return false;
      const [, dx, dy] = DIRS.find(x => x[0] === d)!;
      claimed.delete(pk);
      claimed.add(keyOf(r.x + dx, r.y + dy));
      cmds.push(`M ${r.id} ${d}`);
      return true;
    };

    for (const r of mine) {
      const adjEnemy = enemies.find(e => dist(e.x, e.y, r.x, r.y) <= this.meta.cfg.attack_range);
      if (adjEnemy && (r.cls === 'STANDARD' || (r.x === ev[0] && r.y === ev[1] && adjEnemy.hp <= 15))) {
        cmds.push(`A ${r.id} ${adjEnemy.id}`);
        continue;
      }

      if (r.cls === 'CARRIER') {
        const cap = this.cargoCap(state, r);
        const onVault = r.x === ev[0] && r.y === ev[1];
        if (r.cargo >= cap - 15 || (r.hp <= 30 && r.cargo > 0) || state.turn >= this.meta.maxTurns - dist(r.x, r.y, this.home[0], this.home[1]) - 3) {
          go(r, nearHome);
        } else if (onVault) {
          // Stay put to keep spawn-locking & raiding!
          continue;
        } else {
          go(r, (x, y) => x === ev[0] && y === ev[1]);
        }
        continue;
      }

      if (r.cls === 'STANDARD') {
        if (enemies.length > 0) {
          const target = enemies[0];
          go(r, (x, y) => dist(x, y, target.x, target.y) <= 1);
        } else {
          go(r, (x, y) => dist(x, y, ev[0], ev[1]) <= 3 && !claimed.has(keyOf(x, y)));
        }
        continue;
      }

      // Miner fallback
      const cap = this.cargoCap(state, r);
      if (r.cargo >= cap) go(r, nearHome);
      else if ((this.ore.get(keyOf(r.x, r.y)) ?? 0) > 0) cmds.push(`X ${r.id}`);
      else go(r, (x, y) => (this.ore.get(keyOf(x, y)) ?? 0) > 0 && !claimed.has(keyOf(x, y)));
    }
    return cmds;
  }
}

// 4. Bounty Hunter Bot
class BountyHunterBot extends BaseMemoryBot {
  id = 'hunter';
  name = 'Bounty Hunter';

  protected think(state: ParsedTurn): string[] {
    const cmds: string[] = [];
    const mine = state.rovers.filter(r => r.owner === this.meta.me);
    const enemies = state.rovers.filter(r => r.owner !== this.meta.me);
    const ev = this.enemyVaults()[0] ?? [this.meta.width - 1 - this.home[0], this.meta.height - 1 - this.home[1]];
    let bank = this.meInfo(state).bank;

    const weapLv = this.level(state, 'WEAPON');
    if (weapLv < 2 && mine.length >= 4 && bank >= this.upgradeCost(weapLv + 1) + 100) {
      cmds.push('U WEAPON');
      bank -= this.upgradeCost(weapLv + 1);
    }

    const minersCount = mine.filter(r => r.cls === 'MINER').length;
    const want: ClassName = minersCount < 2 ? 'MINER' : 'STANDARD';
    const vaultFree = !state.rovers.some(r => r.x === this.home[0] && r.y === this.home[1]);
    if (vaultFree && bank >= this.cost(want) && mine.length < 16) {
      cmds.push(`S ${want}`);
      bank -= this.cost(want);
    }

    const claimed = new Set(state.rovers.map(r => keyOf(r.x, r.y)));
    const nearHome = (x: number, y: number) => dist(x, y, this.home[0], this.home[1]) <= this.meta.cfg.deposit_range;

    const go = (r: ParsedRover, goal: (x: number, y: number) => boolean): boolean => {
      if (r.stuck) return false;
      const pk = keyOf(r.x, r.y);
      const blocked = new Set(claimed);
      blocked.delete(pk);
      const d = this.bfsStep(r.x, r.y, goal, blocked, false);
      if (!d) return false;
      const [, dx, dy] = DIRS.find(x => x[0] === d)!;
      claimed.delete(pk);
      claimed.add(keyOf(r.x + dx, r.y + dy));
      cmds.push(`M ${r.id} ${d}`);
      return true;
    };

    for (const r of mine) {
      const adj = enemies
        .filter(e => dist(e.x, e.y, r.x, r.y) <= this.meta.cfg.attack_range)
        .sort((a, b) => a.hp - b.hp)[0];
      if (adj) {
        cmds.push(`A ${r.id} ${adj.id}`);
        continue;
      }

      if (r.cls === 'MINER') {
        const cap = this.cargoCap(state, r);
        if (r.cargo >= cap || (r.cargo > 0 && state.turn >= this.meta.maxTurns - 15)) go(r, nearHome);
        else if ((this.ore.get(keyOf(r.x, r.y)) ?? 0) > 0) cmds.push(`X ${r.id}`);
        else go(r, (x, y) => (this.ore.get(keyOf(x, y)) ?? 0) > 0 && !claimed.has(keyOf(x, y)));
        continue;
      }

      // STANDARD: grab nearby coins or hunt nearest enemy / patrol center & enemy side
      if (r.cargo >= this.cargoCap(state, r)) {
        go(r, nearHome);
        continue;
      }
      const coinTarget = go(r, (x, y) => (this.coins.get(keyOf(x, y)) ?? 0) > 0 && dist(x, y, r.x, r.y) <= 4);
      if (coinTarget) continue;

      if (enemies.length > 0) {
        const nearest = enemies.slice().sort((a, b) => dist(a.x, a.y, r.x, r.y) - dist(b.x, b.y, r.x, r.y))[0];
        go(r, (x, y) => dist(x, y, nearest.x, nearest.y) <= 1);
      } else {
        const cx = Math.trunc(this.meta.width / 2);
        const cy = Math.trunc(this.meta.height / 2);
        const patrolTarget = state.turn % 40 < 20 ? [cx, cy] : [Math.trunc((cx + ev[0]) / 2), Math.trunc((cy + ev[1]) / 2)];
        go(r, (x, y) => dist(x, y, patrolTarget[0], patrolTarget[1]) <= 2 && !claimed.has(keyOf(x, y)));
      }
    }
    return cmds;
  }
}

export function createBuiltinBot(id: BuiltinBotId): BotDriver {
  switch (id) {
    case 'starter':
      return new StarterBot();
    case 'pipeline':
      return new EcoPipelineBot();
    case 'raider':
      return new VaultRaiderBot();
    case 'hunter':
      return new BountyHunterBot();
  }
}
