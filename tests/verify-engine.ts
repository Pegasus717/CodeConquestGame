import fs from 'node:fs';
import assert from 'node:assert/strict';
import { Game, createTurnInput } from '../src/engine/game.ts';
import { Cls } from '../src/engine/types.ts';
import { createBuiltinBot } from '../src/bots/builtinBots.ts';
import mapsJson from '../src/data/maps.json' with { type: 'json' };

// 1. Verify all 20 tournament maps match maps.json stats (ore, rock_pct, mines, oil)
let mapMismatches = 0;
for (const m of mapsJson.maps) {
  const g = new Game({ width: m.width, height: m.height }, 2, m.seed);
  let oreSum = 0;
  let rockCount = 0;
  let mineCount = 0;
  let oilCount = 0;
  const total = m.width * m.height;
  for (let i = 0; i < total; i++) {
    oreSum += g.ore[i];
    rockCount += g.rock[i];
    mineCount += g.hazard[i];
    oilCount += g.oil[i];
  }
  const rockPct = Math.round((rockCount * 1000) / total) / 10;
  const ok = oreSum === m.ore && Math.abs(rockPct - m.rock_pct) < 0.15 && mineCount === m.mines && oilCount === m.oil;
  if (!ok) {
    console.error(`MISMATCH on ${m.id}:`, { got: { oreSum, rockPct, mineCount, oilCount }, expected: m });
    mapMismatches++;
  }
}
assert.equal(mapMismatches, 0, 'All 20 tournament maps must match maps.json');
console.log(`Maps check: ${mapsJson.maps.length}/20 exact matches.`);

// 2. Verify byte-level parity against real C++ replay.json if present
const sampleReplayPath = 'c:/Users/raghu/Downloads/Personal/sahasraa/codeconquest/.cq/matches/20261203-211144_v7-vs-python_s1/replay.json';
if (fs.existsSync(sampleReplayPath)) {
  const rep = JSON.parse(fs.readFileSync(sampleReplayPath, 'utf8'));
  const g = new Game(rep.config, rep.num_players, rep.seed);
  let rockStr = '';
  for (let i = 0; i < g.rock.length; i++) rockStr += g.rock[i] ? '1' : '0';
  const oilArr: number[] = [];
  for (let i = 0; i < g.oil.length; i++) if (g.oil[i]) oilArr.push(i);

  assert.equal(rockStr, rep.rock);
  assert.deepEqual(g.sites, rep.vaults);
  assert.deepEqual(Array.from(g.ore), rep.ore);
  assert.deepEqual(oilArr, rep.oil);
  assert.deepEqual(g.portals, rep.portals);
  assert.deepEqual(g.initial_hazards, rep.hazards);
  assert.deepEqual(g.replay_turns[0].rovers, rep.turns[0].rovers);
  console.log('Replay s1 map + turn 0 parity: 100% exact.');

  const midTurn = Math.min(20, rep.turns.length - 1);
  const gMid = Game.fromReplay(rep, midTurn);
  assert.equal(gMid.turn, rep.turns[midTurn].t);
  assert.deepEqual(gMid.pl.map(p => p.bank), rep.turns[midTurn].banks);
  console.log(`Replay reconstruction at turn ${midTurn}: OK.`);
}

// 3. Verify core turn resolution mechanics (ascending-ID transfer chains, vault spawn-lock, turret, raid)
{
  const g = new Game({ width: 20, height: 20, start_bank: 200 }, 2, 7);
  const [vx, vy] = g.sites[0];
  for (let y = 0; y < g.H; y++) for (let x = 0; x < g.W; x++) g.rock[g.idx(x, y)] = 0;
  g.rovers = [
    { id: 10, owner: 0, x: vx + 3, y: vy, hp: 80, cargo: 40, cls: Cls.MINER, stuck: 0 },
    { id: 11, owner: 0, x: vx + 2, y: vy, hp: 120, cargo: 0, cls: Cls.CARRIER, stuck: 0 },
    { id: 12, owner: 0, x: vx + 1, y: vy, hp: 100, cargo: 0, cls: Cls.STANDARD, stuck: 0 },
    { id: 13, owner: 1, x: vx, y: vy, hp: 120, cargo: 0, cls: Cls.CARRIER, stuck: 0 },
  ];
  const i0 = createTurnInput();
  i0.acts.set(10, { kind: 'T', target: 11, amount: -1 });
  i0.acts.set(11, { kind: 'T', target: 12, amount: -1 });
  i0.spawn = Cls.SCOUT;
  const i1 = createTurnInput();
  const rt = g.advanceTurn([i0, i1]);

  assert.equal(g.pl[0].deposited, 40, 'Ascending ID chain must deposit in 1 turn');
  assert.equal(g.rovers.find(r => r.id === 13)!.hp, 110, 'Vault turret must deal 10 dmg');
  assert.equal(g.rovers.find(r => r.id === 13)!.cargo, 25, 'Vault raider must steal 25');
  assert.equal(g.rovers.filter(r => r.owner === 0).length, 3, 'Enemy on vault must block spawn');
  assert.ok(rt.events.some(e => e[0] === 'dep' && e[2] === 40));
  console.log('Core mechanics (chain transfer, turret, raid, spawn-lock): OK.');
}

// 4. Verify built-in bots play a full 30-turn simulation cleanly
{
  const g = new Game({ width: 32, height: 32, max_turns: 30 }, 2, 11);
  const b0 = createBuiltinBot('pipeline');
  const b1 = createBuiltinBot('raider');
  await b0.init(g.initText(0), 0, 3000);
  await b1.init(g.initText(1), 1, 3000);
  while (!g.gameOver()) {
    const nextT = g.turn + 1;
    g.turn = nextT;
    const f0 = g.frame(0, true);
    const f1 = g.frame(1, true);
    g.turn = nextT - 1;
    const [r0, r1] = await Promise.all([b0.decide(f0, nextT, 250), b1.decide(f1, nextT, 250)]);
    const i0 = g.parseCommands(0, r0.commandLine.split(';').slice(1).join(';'));
    const i1 = g.parseCommands(1, r1.commandLine.split(';').slice(1).join(';'));
    g.advanceTurn([i0, i1]);
  }
  assert.equal(g.turn, 30);
  console.log(`Built-in bots 30-turn sim: Pipeline bank=${g.pl[0].bank}, Raider bank=${g.pl[1].bank} (OK).`);
}
