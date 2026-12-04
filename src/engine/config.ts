// Exact mirror of Engine/engine/config.hpp

export interface Config {
  // ---- world ----
  width: number;
  height: number;
  max_turns: number;
  rock_pct: number;
  hazard_pct: number;
  ore_clusters: number;
  ore_peak: number;
  oil_pct: number;
  portal_pairs: number;

  // ---- economy ----
  start_bank: number;
  start_rovers: number;
  spawn_cost: number;
  max_rovers: number;

  // ---- rover base stats (level 0) ----
  base_hp: number;
  base_cargo: number;
  base_mine: number;
  base_attack: number;
  base_vision: number;
  base_sense: number;
  attack_range: number;
  transfer_range: number;

  // ---- rover classes ----
  miner_cost: number;
  miner_hp: number;
  miner_cargo: number;
  miner_mine: number;
  miner_attack: number;
  miner_vision: number;
  miner_sense: number;

  carrier_cost: number;
  carrier_hp: number;
  carrier_cargo: number;
  carrier_mine: number;
  carrier_attack: number;
  carrier_vision: number;
  carrier_sense: number;

  scout_cost: number;
  scout_hp: number;
  scout_cargo: number;
  scout_mine: number;
  scout_attack: number;
  scout_vision: number;
  scout_sense: number;

  // ---- upgrades ----
  max_level: number;
  up_cost_1: number;
  up_cost_2: number;
  up_cost_3: number;
  up_hp: number;
  up_cargo: number;
  up_mine: number;
  up_attack: number;
  up_vision: number;
  up_sense: number;

  // ---- hazards, vaults, raids ----
  hazard_damage: number;
  scan_cost: number;
  scan_radius: number;
  turret_damage: number;
  turret_range: number;
  salvage_pct: number;
  bounty_pct: number;
  raid_rate: number;
  deposit_range: number;

  // ---- timing / discipline ----
  turn_ms: number;
  init_ms: number;
  max_strikes: number;
}

export const DEFAULT_CONFIG: Config = {
  width: 32,
  height: 32,
  max_turns: 300,
  rock_pct: 45,
  hazard_pct: 4,
  ore_clusters: 7,
  ore_peak: 140,
  oil_pct: 3,
  portal_pairs: 1,

  start_bank: 100,
  start_rovers: 2,
  spawn_cost: 100,
  max_rovers: 40,

  base_hp: 100,
  base_cargo: 60,
  base_mine: 10,
  base_attack: 20,
  base_vision: 4,
  base_sense: 0,
  attack_range: 1,
  transfer_range: 1,

  miner_cost: 115,
  miner_hp: 80,
  miner_cargo: 140,
  miner_mine: 200,
  miner_attack: 50,
  miner_vision: 0,
  miner_sense: 0,

  carrier_cost: 75,
  carrier_hp: 120,
  carrier_cargo: 300,
  carrier_mine: 0,
  carrier_attack: 50,
  carrier_vision: 0,
  carrier_sense: 0,

  scout_cost: 70,
  scout_hp: 60,
  scout_cargo: 50,
  scout_mine: 50,
  scout_attack: 50,
  scout_vision: 3,
  scout_sense: 2,

  max_level: 3,
  up_cost_1: 150,
  up_cost_2: 300,
  up_cost_3: 600,
  up_hp: 40,
  up_cargo: 30,
  up_mine: 5,
  up_attack: 10,
  up_vision: 1,
  up_sense: 1,

  hazard_damage: 60,
  scan_cost: 25,
  scan_radius: 6,
  turret_damage: 10,
  turret_range: 2,
  salvage_pct: 0,
  bounty_pct: 60,
  raid_rate: 25,
  deposit_range: 1,

  turn_ms: 250,
  init_ms: 3000,
  max_strikes: 3,
};

// Exact field order of Config::fields() in config.hpp (for INIT CONFIG block)
export const CONFIG_KEYS: (keyof Config)[] = [
  'width', 'height', 'max_turns',
  'rock_pct', 'hazard_pct',
  'ore_clusters', 'ore_peak', 'oil_pct', 'portal_pairs',
  'start_bank', 'start_rovers',
  'spawn_cost', 'max_rovers',
  'base_hp', 'base_cargo', 'base_mine',
  'base_attack', 'base_vision', 'base_sense',
  'attack_range', 'transfer_range',
  'miner_cost', 'miner_hp', 'miner_cargo', 'miner_mine',
  'miner_attack', 'miner_vision', 'miner_sense',
  'carrier_cost', 'carrier_hp', 'carrier_cargo', 'carrier_mine',
  'carrier_attack', 'carrier_vision', 'carrier_sense',
  'scout_cost', 'scout_hp', 'scout_cargo', 'scout_mine',
  'scout_attack', 'scout_vision', 'scout_sense',
  'max_level', 'up_cost_1', 'up_cost_2', 'up_cost_3',
  'up_hp', 'up_cargo', 'up_mine',
  'up_attack', 'up_vision', 'up_sense',
  'hazard_damage', 'scan_cost', 'scan_radius', 'turret_damage',
  'turret_range', 'salvage_pct', 'bounty_pct', 'raid_rate', 'deposit_range',
  'turn_ms', 'init_ms', 'max_strikes',
];

export function upgradeCost(cfg: Config, nextLevel: number): number {
  if (nextLevel <= 1) return cfg.up_cost_1;
  if (nextLevel === 2) return cfg.up_cost_2;
  if (nextLevel === 3) return cfg.up_cost_3;
  return cfg.up_cost_3 * (1 << (nextLevel - 3));
}

export function validateConfig(cfg: Config): void {
  const req = (ok: boolean, msg: string) => {
    if (!ok) throw new Error(msg);
  };
  req(cfg.width >= 16 && cfg.width <= 96 && cfg.height >= 16 && cfg.height <= 96, 'width/height must be in [16, 96]');
  req(cfg.max_turns >= 1 && cfg.max_turns <= 5000, 'max_turns must be in [1, 5000]');
  req(cfg.start_rovers >= 0 && cfg.start_rovers <= 6, 'start_rovers must be in [0, 6]');
  req(cfg.max_rovers >= 1 && cfg.max_rovers <= 500, 'max_rovers must be in [1, 500]');
  req(cfg.turn_ms >= 1 && cfg.init_ms >= 1 && cfg.max_strikes >= 0, 'bad timing config');
  req(cfg.max_level >= 0 && cfg.max_level <= 10, 'max_level must be in [0, 10]');
  req(cfg.base_vision >= 1 && cfg.base_sense >= 0 && cfg.attack_range >= 1 && cfg.transfer_range >= 0 && cfg.scan_radius >= 0, 'bad radii');
  req(cfg.spawn_cost >= 1 && cfg.miner_cost >= 1 && cfg.carrier_cost >= 1 && cfg.scout_cost >= 1, 'class costs must be >= 1');
  req(cfg.miner_hp >= 1 && cfg.carrier_hp >= 1 && cfg.scout_hp >= 1, 'class hp must be >= 1%');
  req(cfg.portal_pairs >= 0 && cfg.portal_pairs <= 4 && cfg.oil_pct >= 0 && cfg.oil_pct <= 30, 'portal_pairs in [0, 4], oil_pct in [0, 30]');
}
