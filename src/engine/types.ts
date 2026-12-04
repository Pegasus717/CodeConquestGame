import type { Config } from './config.ts';

export const Up = {
  CARGO: 0,
  DRILL: 1,
  ARMOR: 2,
  WEAPON: 3,
  SENSOR: 4,
} as const;
export type Up = (typeof Up)[keyof typeof Up];
export const NUP = 5;
export const UP_NAMES = ['CARGO', 'DRILL', 'ARMOR', 'WEAPON', 'SENSOR'] as const;
export type UpgradeName = (typeof UP_NAMES)[number];

export const Cls = {
  STANDARD: 0,
  MINER: 1,
  CARRIER: 2,
  SCOUT: 3,
} as const;
export type Cls = (typeof Cls)[keyof typeof Cls];
export const NCLS = 4;
export const CLS_NAMES = ['STANDARD', 'MINER', 'CARRIER', 'SCOUT'] as const;
export type ClassName = (typeof CLS_NAMES)[number];

export const DX = [0, 1, 0, -1] as const;
export const DY = [-1, 0, 1, 0] as const;
export const DIRC = ['N', 'E', 'S', 'W'] as const;
export type DirChar = (typeof DIRC)[number];

export interface Rover {
  id: number;
  owner: number;
  x: number;
  y: number;
  hp: number;
  cargo: number;
  cls: Cls;
  stuck: number; // 0 or 1
}

export interface Player {
  name: string;
  bank: number;
  lvl: [number, number, number, number, number];
  eliminated: boolean;
  elim_turn: number;
  elim_reason: string;
  strikes: number;
  timeouts: number;
  think_ms_total: number;
  think_ms_max: number;
  answers: number;
  revealed: Uint8Array;
  portal_known: Uint8Array;
  mined: number;
  deposited: number;
  raided: number;
  raided_from: number;
  picked: number;
  transferred: number;
  kills: number;
  lost: number;
  spawned: number;
  scans: number;
  spawned_cls: [number, number, number, number];
  warnings: string[];
}

export interface Action {
  kind: 'M' | 'X' | 'A' | 'T' | 'R';
  dir?: number;    // 0..3 for M
  target?: number; // rover id for A / T
  amount?: number; // -1 or >0 for T
}

export interface TurnInput {
  acts: Map<number, Action>;
  spawn: Cls | -1;
  upgrade: Up | -1;
}

export interface ClassStats {
  cost: number;
  hp: number;
  cargo: number;
  mine: number;
  attack: number;
  vision: number;
  sense: number;
}

export type ReplayEvent =
  | ['up', number, UpgradeName, number]
  | ['atk', number, number]
  | ['die', number, string]
  | ['warp', number, number, number]
  | ['haz', number, number, number]
  | ['pick', number, number]
  | ['scan', number, number]
  | ['xfer', number, number, number]
  | ['turret', number, number]
  | ['dep', number, number]
  | ['raid', number, number, number]
  | ['spawn', number, number, ClassName]
  | ['elim', number, string];

export interface ReplayTurn {
  t: number;
  rovers: [number, number, number, number, number, number, number, number][];
  banks: number[];
  levels: number[][];
  alive: number[];
  ore: [number, number][];
  coins: [number, number][];
  events: ReplayEvent[];
}

export interface PlayerResult {
  index: number;
  name: string;
  rank: number;
  score: number;
  eliminated: boolean;
  reason: string;
  timeouts: number;
  max_ms: number;
  avg_ms: number;
  rovers: number;
  mined: number;
  deposited: number;
  raided: number;
  raided_from: number;
  picked: number;
  transferred: number;
  kills: number;
  lost: number;
  spawned: number;
  scans: number;
  spawned_by_class: number[];
  levels: number[];
}

export interface MatchResult {
  seed: number;
  turns_played: number;
  winner: number;
  players: PlayerResult[];
}

export interface ReplayData {
  format: 'code-conquest-replay';
  version: number;
  seed: number;
  width: number;
  height: number;
  num_players: number;
  players: string[];
  classes: string[];
  config: Config;
  rock: string;
  oil: number[];
  portals: [number, number][];
  hazards: number[];
  vaults: [number, number][];
  ore: number[];
  turns: ReplayTurn[];
  result: MatchResult;
}

export interface MapPreset {
  id: string;
  width: number;
  height: number;
  seed: number;
  ore: number;
  rock_pct: number;
  mines: number;
  oil: number;
}
