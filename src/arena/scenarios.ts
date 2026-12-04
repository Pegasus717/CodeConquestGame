import type { BuiltinBotId } from '../bots/builtinBots.ts';
import { createTurnInput, Game, makeEmptyPlayer } from '../engine/game.ts';
import { Cls, DX, DY, type TurnInput } from '../engine/types.ts';

export type ArenaScenarioId =
  | 'crystal-rush'
  | 'minefield-recon'
  | 'bounty-ambush'
  | 'portal-flank'
  | 'vault-siege'
  | 'arena-boss';

export interface ArenaScenarioEval {
  won: boolean;
  lost: boolean;
  progressText: string;
  outcomeReason?: string;
}

export interface ArenaScenario {
  id: ArenaScenarioId;
  order: number;
  title: string;
  subtitle: string;
  mechanicTag: string;
  lesson: string;
  objective: string;
  hint: string;
  numPlayers: 1 | 2;
  width: number;
  height: number;
  maxTurns: number;
  builtinOpponent?: BuiltinBotId;
  evaluate: (g: Game) => ArenaScenarioEval;
  scriptedEnemyTurn?: (g: Game) => TurnInput;
}

function initCustomGame(
  width: number,
  height: number,
  maxTurns: number,
  numPlayers: 1 | 2,
  seed: number,
  populate: (g: Game) => void
): Game {
  const g = new Game({ width, height, max_turns: maxTurns }, numPlayers, seed, true);
  const size = width * height;
  g.rock = new Uint8Array(size);
  g.hazard = new Uint8Array(size);
  g.oil = new Uint8Array(size);
  g.ore = new Int32Array(size);
  g.coins = new Int32Array(size);
  g.portal_at = new Int32Array(size).fill(-1);
  g.portals = [];
  g.sites = [];
  g.rovers = [];
  g.pl = [];
  g.next_id = 0;
  g.turn = 0;
  g.events = [];
  g.replay_turns = [];

  populate(g);

  g.ore_prev = new Int32Array(g.ore);
  g.coins_prev = new Int32Array(g.coins);
  g.initial_ore = Array.from(g.ore);
  g.initial_hazards = [];
  for (let i = 0; i < size; i++) {
    if (g.hazard[i]) g.initial_hazards.push(i);
  }
  g.recordTurn();
  return g;
}

function addRover(g: Game, owner: number, x: number, y: number, cls: Cls, cargo = 0, hpOverride?: number) {
  const hp = hpOverride ?? g.maxHp(owner, cls);
  g.rovers.push({
    id: g.next_id++,
    owner,
    x,
    y,
    hp,
    cargo,
    cls,
    stuck: 0,
  });
}

function stepToward(g: Game, fromX: number, fromY: number, toX: number, toY: number): number | null {
  let bestDir: number | null = null;
  let bestDist = Math.abs(fromX - toX) + Math.abs(fromY - toY);
  for (let d = 0; d < 4; d++) {
    const nx = fromX + DX[d];
    const ny = fromY + DY[d];
    if (!g.inb(nx, ny) || g.rock[g.idx(nx, ny)]) continue;
    const dist = Math.abs(nx - toX) + Math.abs(ny - toY);
    if (dist < bestDist) {
      bestDist = dist;
      bestDir = d;
    }
  }
  return bestDir;
}

export const ARENA_SCENARIOS: ArenaScenario[] = [
  {
    id: 'crystal-rush',
    order: 1,
    title: 'Crystal Rush',
    subtitle: 'Mining, DRILL Upgrade & Carrier Transfer',
    mechanicTag: 'Economy & Logistics',
    lesson:
      'Miners mine 2x faster (20 ore/turn base) while Carriers hold 300% cargo (180 base) and transfer smoothly in 1 turn.',
    objective: 'Bank 400 ore within 20 turns.',
    hint: 'Upgrade DRILL (+150 ore) or park Miners on the crystal, Mine Full (G), then hand off with Transfer (X) to your Carrier!',
    numPlayers: 1,
    width: 20,
    height: 16,
    maxTurns: 20,
    evaluate: g => {
      const bank = g.pl[0].bank;
      if (bank >= 400) {
        return { won: true, lost: false, progressText: `Banked ${bank}/400 ore!`, outcomeReason: 'Vault quota reached' };
      }
      if (g.turn >= 20) {
        return { won: false, lost: true, progressText: `Banked ${bank}/400 ore`, outcomeReason: 'Out of turns (20/20)' };
      }
      return { won: false, lost: false, progressText: `Banked ${bank} / 400 ore` };
    },
  },
  {
    id: 'minefield-recon',
    order: 2,
    title: 'Minefield Fog & Scout Scan',
    subtitle: 'Concealed Mines, Sensor Vision & Custom Path',
    mechanicTag: 'Vision & Hazards',
    lesson:
      'Concealed mines hit -60 HP once when stepped on. Scouts sense mines nearby and Scan (Q) reveals all mines in radius 6 permanently!',
    objective: 'Collect coins/ore across the canyon to bank 260 ore within 24 turns.',
    hint: 'Send your Scout (#0) forward, press Scan (Q), then use Draw Path (P) so your Miner safely walks around red mines to the gold coins & crystal!',
    numPlayers: 1,
    width: 20,
    height: 16,
    maxTurns: 24,
    evaluate: g => {
      const bank = g.pl[0].bank;
      const aliveRovers = g.roverCount(0);
      if (bank >= 260) {
        return { won: true, lost: false, progressText: `Banked ${bank}/260 ore!`, outcomeReason: 'Cache recovered safely' };
      }
      if (aliveRovers === 0 && bank < 70) {
        return { won: false, lost: true, progressText: `Wiped out in minefield`, outcomeReason: 'All rovers lost to mines' };
      }
      if (g.turn >= 24) {
        return { won: false, lost: true, progressText: `Banked ${bank}/260 ore`, outcomeReason: 'Time limit reached' };
      }
      return { won: false, lost: false, progressText: `Banked ${bank} / 260 ore · ${g.pl[0].scans} scans` };
    },
  },
  {
    id: 'bounty-ambush',
    order: 3,
    title: 'Bounty Ambush',
    subtitle: 'Combat Duels, WEAPON Upgrades & Salvage Coins',
    mechanicTag: 'Combat & Bounties',
    lesson:
      'Destroyed enemies drop 60% of carried cargo + half their build cost as gold coins on the map! Upgrading WEAPON pushes burst damage past breakpoints.',
    objective: 'Destroy all 3 enemy raiders & bank 220 ore within 22 turns.',
    hint: 'Buy WEAPON upgrade (150 ore), use Chase / Attack buttons on nearby enemies, and walk over dropped yellow coin stacks!',
    numPlayers: 2,
    width: 20,
    height: 16,
    maxTurns: 22,
    scriptedEnemyTurn: g => {
      const inp = createTurnInput();
      for (const r of g.rovers) {
        if (r.owner !== 1) continue;
        // Attack adjacent P0 rover if next to one, else patrol near center
        const adj = g.rovers.find(t => t.owner === 0 && Math.abs(t.x - r.x) + Math.abs(t.y - r.y) === 1);
        if (adj) {
          inp.acts.set(r.id, { kind: 'A', target: adj.id });
        } else if (g.ore[g.idx(r.x, r.y)] > 0 && r.cargo < 60 && r.cls !== Cls.CARRIER) {
          inp.acts.set(r.id, { kind: 'X' });
        } else if (r.cargo >= 50) {
          const d = stepToward(g, r.x, r.y, g.sites[1][0], g.sites[1][1]);
          if (d !== null) inp.acts.set(r.id, { kind: 'M', dir: d });
        }
      }
      return inp;
    },
    evaluate: g => {
      const kills = g.pl[0].kills;
      const bank = g.pl[0].bank;
      const enemyRovers = g.roverCount(1);
      if (enemyRovers === 0 && bank >= 220) {
        return { won: true, lost: false, progressText: `Kills 3/3 · Bank ${bank}/220!`, outcomeReason: 'All ambushers eliminated & looted' };
      }
      if (g.roverCount(0) === 0 && bank < 70) {
        return { won: false, lost: true, progressText: `Fleet destroyed`, outcomeReason: 'Your squad was defeated' };
      }
      if (g.turn >= 22) {
        return { won: false, lost: true, progressText: `Kills ${kills}/3 · Bank ${bank}/220`, outcomeReason: 'Time expired' };
      }
      return { won: false, lost: false, progressText: `Kills ${kills}/3 (${enemyRovers} left) · Bank ${bank} / 220` };
    },
  },
  {
    id: 'portal-flank',
    order: 4,
    title: 'Portal Flank & Oil Gauntlet',
    subtitle: 'Oil Stuck Penalty vs Instant Portal Teleport',
    mechanicTag: 'Mobility & Map Control',
    lesson:
      'Stepping into Oil marks stuck=1 (burning an entire extra turn). Stepping onto a numbered swirling Portal warps immediately to its linked partner!',
    objective: 'Bank or raid 260 ore within 18 turns using the Portal shortcut.',
    hint: 'Notice the middle canyon bridge is soaked in sticky Oil. Walk onto swirling Portal #1 at top-left to ambush the unguarded eastern cluster & vault!',
    numPlayers: 2,
    width: 20,
    height: 16,
    maxTurns: 18,
    scriptedEnemyTurn: g => {
      const inp = createTurnInput();
      for (const r of g.rovers) {
        if (r.owner !== 1) continue;
        const adj = g.rovers.find(t => t.owner === 0 && Math.abs(t.x - r.x) + Math.abs(t.y - r.y) === 1);
        if (adj) inp.acts.set(r.id, { kind: 'A', target: adj.id });
        else if (g.ore[g.idx(r.x, r.y)] > 0) inp.acts.set(r.id, { kind: 'X' });
      }
      return inp;
    },
    evaluate: g => {
      const score = g.pl[0].bank;
      if (score >= 260) {
        return { won: true, lost: false, progressText: `Banked ${score}/260!`, outcomeReason: 'Portal flank succeeded' };
      }
      if (g.turn >= 18) {
        return { won: false, lost: true, progressText: `Bank ${score}/260`, outcomeReason: 'Time limit reached (18 turns)' };
      }
      return { won: false, lost: false, progressText: `Bank ${score} / 260 ore · Raided ${g.pl[0].raided}` };
    },
  },
  {
    id: 'vault-siege',
    order: 5,
    title: 'Vault Siege & Turret Line',
    subtitle: 'Turret Range 2, Vault Raids & Spawn-Locking',
    mechanicTag: 'Siege & Endgames',
    lesson:
      'Vault Turrets hit the closest enemy inside Manhattan range 2 for -10 HP/turn. Standing on an enemy Vault steals 25 ore/turn AND blocks their spawns!',
    objective: 'Raid 75+ ore from the Orange Vault (or eliminate Orange) within 22 turns.',
    hint: 'Upgrade ARMOR (+40 HP) or escort your tough Carrier onto Orange Vault (17, 7) — it steals 25 ore/turn while absorbing turret fire!',
    numPlayers: 2,
    width: 20,
    height: 16,
    maxTurns: 22,
    scriptedEnemyTurn: g => {
      const inp = createTurnInput();
      for (const r of g.rovers) {
        if (r.owner !== 1) continue;
        const adj = g.rovers.find(t => t.owner === 0 && Math.abs(t.x - r.x) + Math.abs(t.y - r.y) === 1);
        if (adj) inp.acts.set(r.id, { kind: 'A', target: adj.id });
      }
      return inp;
    },
    evaluate: g => {
      const raided = g.pl[0].raided;
      if (g.pl[1].eliminated || raided >= 75) {
        return { won: true, lost: false, progressText: `Raided ${raided}/75 ore!`, outcomeReason: 'Enemy vault cracked!' };
      }
      if (g.roverCount(0) === 0 && g.pl[0].bank < 70) {
        return { won: false, lost: true, progressText: `Attackers wiped`, outcomeReason: 'Siege failed under turret fire' };
      }
      if (g.turn >= 22) {
        return { won: false, lost: true, progressText: `Raided ${raided}/75 ore`, outcomeReason: 'Time expired' };
      }
      return { won: false, lost: false, progressText: `Raided ${raided} / 75 ore · Enemy Bank ${g.pl[1].bank}` };
    },
  },
  {
    id: 'arena-boss',
    order: 6,
    title: 'Apex Skirmish vs Raider Bot',
    subtitle: 'Full Strategic Duel on a Compact 24×18 Arena',
    mechanicTag: 'Full Boss Battle',
    lesson:
      'Combine everything: Scout scans, Miner/Carrier supply chains, key upgrade breakpoints, and opportunistic Vault raids against a real AI opponent.',
    objective: 'Finish 80 turns with a higher Bank than Vault Raider AI (or eliminate it).',
    hint: 'Contest middle ore early with 1 Standard guard behind your Miners, upgrade CARGO or WEAPON before clashing, and protect your vault!',
    numPlayers: 2,
    width: 24,
    height: 18,
    maxTurns: 80,
    builtinOpponent: 'raider',
    evaluate: g => {
      if (g.pl[1].eliminated) {
        return { won: true, lost: false, progressText: `Enemy eliminated!`, outcomeReason: 'Knockout victory!' };
      }
      if (g.pl[0].eliminated) {
        return { won: false, lost: true, progressText: `Your vault wiped out`, outcomeReason: 'Defeated by Raider' };
      }
      if (g.turn >= 80) {
        const diff = g.pl[0].bank - g.pl[1].bank;
        return {
          won: diff > 0,
          lost: diff <= 0,
          progressText: `You ${g.pl[0].bank} vs Raider ${g.pl[1].bank}`,
          outcomeReason: diff > 0 ? 'Out-scored Raider Bot!' : 'Out-banked by Raider Bot',
        };
      }
      return {
        won: false,
        lost: false,
        progressText: `Score ${g.pl[0].bank} vs ${g.pl[1].bank} (Turn ${g.turn}/80)`,
      };
    },
  },
];

export function buildArenaGame(id: ArenaScenarioId): { game: Game; scenario: ArenaScenario } {
  const scenario = ARENA_SCENARIOS.find(s => s.id === id) ?? ARENA_SCENARIOS[0];

  if (id === 'arena-boss') {
    const g = new Game({ width: scenario.width, height: scenario.height, max_turns: scenario.maxTurns }, 2, 77);
    g.pl[0].name = 'Challenger (You)';
    g.pl[1].name = 'Vault Raider Boss';
    return { game: g, scenario };
  }

  const game = initCustomGame(scenario.width, scenario.height, scenario.maxTurns, scenario.numPlayers, 101, g => {
    const setRock = (x: number, y: number) => {
      if (g.inb(x, y)) g.rock[g.idx(x, y)] = 1;
    };

    if (id === 'crystal-rush') {
      g.sites = [[2, 6]];
      g.pl = [makeEmptyPlayer(g.W, g.H, 0, 150)];
      g.pl[0].name = 'You (Quartermaster)';
      for (const [rx, ry] of [[6, 3], [6, 4], [6, 8], [6, 9], [11, 4], [11, 5], [11, 6], [11, 7]]) setRock(rx, ry);
      g.ore[g.idx(9, 5)] = 280;
      g.ore[g.idx(9, 6)] = 280;
      g.ore[g.idx(10, 5)] = 180;
      g.ore[g.idx(10, 6)] = 180;
      addRover(g, 0, 8, 5, Cls.MINER);
      addRover(g, 0, 8, 6, Cls.MINER);
      addRover(g, 0, 5, 6, Cls.CARRIER);
    } else if (id === 'minefield-recon') {
      g.sites = [[2, 6]];
      g.pl = [makeEmptyPlayer(g.W, g.H, 0, 100)];
      g.pl[0].name = 'You (Pathfinder)';
      // Canyon rock wall at x=9 with top (y=3,4) and bottom (y=11,12) openings
      for (let y = 0; y < g.H; y++) {
        if (y !== 3 && y !== 4 && y !== 11 && y !== 12) setRock(9, y);
      }
      // Concealed mines along north/center/south paths
      for (const [hx, hy] of [[8, 3], [10, 3], [9, 4], [11, 11], [8, 12], [12, 7], [12, 9]]) {
        g.hazard[g.idx(hx, hy)] = 1;
      }
      // Coins & ore cache on east side
      g.coins[g.idx(11, 4)] = 110;
      g.coins[g.idx(13, 11)] = 110;
      g.ore[g.idx(14, 7)] = 260;
      g.ore[g.idx(14, 8)] = 260;
      addRover(g, 0, 5, 6, Cls.SCOUT);
      addRover(g, 0, 3, 5, Cls.MINER);
    } else if (id === 'bounty-ambush') {
      g.sites = [[2, 6], [15, 6]];
      g.pl = [makeEmptyPlayer(g.W, g.H, 0, 150), makeEmptyPlayer(g.W, g.H, 0, 40)];
      g.pl[0].name = 'You (Squad)';
      g.pl[1].name = 'Raider Patrol';
      for (const [rx, ry] of [[8, 2], [8, 3], [8, 8], [8, 9]]) setRock(rx, ry);
      g.ore[g.idx(10, 5)] = 160;
      g.ore[g.idx(10, 6)] = 160;
      addRover(g, 0, 5, 5, Cls.STANDARD);
      addRover(g, 0, 5, 6, Cls.STANDARD);
      addRover(g, 0, 4, 7, Cls.SCOUT);
      // Loaded enemies carrying ore (drop 60% + half build cost as coins!)
      addRover(g, 1, 9, 5, Cls.MINER, 75, 55);
      addRover(g, 1, 10, 6, Cls.CARRIER, 110, 80);
      addRover(g, 1, 11, 5, Cls.STANDARD, 60, 75);
    } else if (id === 'portal-flank') {
      const portalA = g.idx(5, 2);
      const portalB = g.idx(15, 11);
      g.sites = [[2, 7], [17, 11]];
      g.portals = [[portalA, portalB]];
      g.portal_at[portalA] = 0;
      g.portal_at[portalB] = 0;
      g.pl = [makeEmptyPlayer(g.W, g.H, 1, 120), makeEmptyPlayer(g.W, g.H, 1, 300)];
      g.pl[0].name = 'You (Flanker)';
      g.pl[1].name = 'Eastern Guard';
      // Dividing wall at x=10 with narrow oil bridge at y=6..7
      for (let y = 0; y < g.H; y++) {
        if (y !== 6 && y !== 7) setRock(10, y);
      }
      for (let x = 8; x <= 12; x++) {
        g.oil[g.idx(x, 6)] = 1;
        g.oil[g.idx(x, 7)] = 1;
      }
      g.coins[g.idx(14, 11)] = 120;
      g.coins[g.idx(15, 9)] = 100;
      g.ore[g.idx(14, 9)] = 180;
      addRover(g, 0, 4, 3, Cls.CARRIER);
      addRover(g, 0, 4, 5, Cls.STANDARD);
      addRover(g, 1, 16, 10, Cls.MINER, 80);
    } else if (id === 'vault-siege') {
      g.sites = [[2, 7], [16, 7]];
      g.pl = [makeEmptyPlayer(g.W, g.H, 0, 150), makeEmptyPlayer(g.W, g.H, 0, 360)];
      g.pl[0].name = 'You (Siege)';
      g.pl[1].name = 'Citadel Defender';
      for (const [rx, ry] of [[13, 4], [13, 5], [13, 9], [13, 10]]) setRock(rx, ry);
      addRover(g, 0, 11, 6, Cls.STANDARD);
      addRover(g, 0, 11, 8, Cls.STANDARD);
      addRover(g, 0, 10, 7, Cls.CARRIER);
      addRover(g, 1, 15, 7, Cls.STANDARD, 0, 90);
    }
  });

  return { game, scenario };
}
