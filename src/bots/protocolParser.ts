import type { ClassName, UpgradeName } from '../engine/types.ts';

export interface ParsedInit {
  me: number;
  numPlayers: number;
  width: number;
  height: number;
  maxTurns: number;
  cfg: Record<string, number>;
  vaults: Map<number, [number, number]>;
}

export interface ParsedRover {
  id: number;
  owner: number;
  x: number;
  y: number;
  hp: number;
  cargo: number;
  cls: ClassName;
  stuck: boolean;
}

export interface ParsedPlayerInfo {
  bank: number;
  alive: boolean;
  levels: Record<UpgradeName, number>;
}

export interface ParsedCell {
  x: number;
  y: number;
  type: '.' | '#' | '~' | 'P' | 'H';
  ore: number;
  coins: number;
}

export interface ParsedTurn {
  turn: number;
  players: Map<number, ParsedPlayerInfo>;
  rovers: ParsedRover[];
  cells: ParsedCell[];
  portals: [number, number, number, number][];
  warnings: string[];
}

const UPGRADES: UpgradeName[] = ['CARGO', 'DRILL', 'ARMOR', 'WEAPON', 'SENSOR'];

export function parseInitBlock(text: string): ParsedInit {
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(l => l && l !== 'END');
  let i = 0;
  const initParts = lines[i++].split(/\s+/);
  const me = Number(initParts[1]);
  const numPlayers = Number(initParts[2]);
  const width = Number(initParts[3]);
  const height = Number(initParts[4]);
  const maxTurns = Number(initParts[5]);

  const cfg: Record<string, number> = {};
  const cfgCount = Number(lines[i++].split(/\s+/)[1]);
  for (let k = 0; k < cfgCount; k++) {
    const [key, val] = lines[i++].split(/\s+/);
    cfg[key] = Number(val);
  }

  const vaults = new Map<number, [number, number]>();
  const vCount = Number(lines[i++].split(/\s+/)[1]);
  for (let k = 0; k < vCount; k++) {
    const [p, x, y] = lines[i++].split(/\s+/).map(Number);
    vaults.set(p, [x, y]);
  }

  return { me, numPlayers, width, height, maxTurns, cfg, vaults };
}

export function parseTurnBlock(text: string): ParsedTurn {
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(l => l && l !== 'END');
  let i = 0;
  const turn = Number(lines[i++].split(/\s+/)[1]);

  const players = new Map<number, ParsedPlayerInfo>();
  const pCount = Number(lines[i++].split(/\s+/)[1]);
  for (let k = 0; k < pCount; k++) {
    const parts = lines[i++].split(/\s+/).map(Number);
    const levels = {} as Record<UpgradeName, number>;
    UPGRADES.forEach((u, idx) => {
      levels[u] = parts[3 + idx];
    });
    players.set(parts[0], { bank: parts[1], alive: parts[2] === 1, levels });
  }

  const rovers: ParsedRover[] = [];
  const rCount = Number(lines[i++].split(/\s+/)[1]);
  for (let k = 0; k < rCount; k++) {
    const [id, owner, x, y, hp, cargo, cls, stuck] = lines[i++].split(/\s+/);
    rovers.push({
      id: Number(id),
      owner: Number(owner),
      x: Number(x),
      y: Number(y),
      hp: Number(hp),
      cargo: Number(cargo),
      cls: cls as ClassName,
      stuck: stuck === '1',
    });
  }

  const cells: ParsedCell[] = [];
  const cCount = Number(lines[i++].split(/\s+/)[1]);
  for (let k = 0; k < cCount; k++) {
    const [x, y, t, o, c] = lines[i++].split(/\s+/);
    cells.push({
      x: Number(x),
      y: Number(y),
      type: t as ParsedCell['type'],
      ore: Number(o),
      coins: Number(c),
    });
  }

  const portals: [number, number, number, number][] = [];
  const ptCount = Number(lines[i++].split(/\s+/)[1]);
  for (let k = 0; k < ptCount; k++) {
    const [ax, ay, bx, by] = lines[i++].split(/\s+/).map(Number);
    portals.push([ax, ay, bx, by]);
  }

  const warnings: string[] = [];
  const wCount = Number(lines[i++].split(/\s+/)[1]);
  for (let k = 0; k < wCount; k++) {
    warnings.push(lines[i++]);
  }

  return { turn, players, rovers, cells, portals, warnings };
}
