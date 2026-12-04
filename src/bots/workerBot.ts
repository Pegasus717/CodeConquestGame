import type { BotDriver, BotTurnResult } from './botInterface.ts';

export const JS_BOT_TEMPLATE = `// Code Conquest Browser JS Bot Template
// Runs in a sandboxed Web Worker on any OS!
//
// Option A: Implement onInit(initText) and onTurn(turnText) using the raw protocol.
// Option B: Implement decide(state) where state is already parsed for you!

function dist(a, b) {
  return Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
}

function decide(state) {
  const cmds = [];
  const me = state.players[state.me];
  const vault = state.vaults[state.me];

  // Spawn a Miner if we have >= 115 ore and vault is free
  const vaultOccupied = state.rovers.some(r => r.x === vault.x && r.y === vault.y);
  if (!vaultOccupied && me.bank >= 115 && state.myRovers.length < 12) {
    cmds.push('S MINER');
  }

  const dirs = [['N', 0, -1], ['E', 1, 0], ['S', 0, 1], ['W', -1, 0]];
  for (const r of state.myRovers) {
    const adjEnemy = state.enemies.find(e => dist(e, r) <= 1);
    if (adjEnemy) {
      cmds.push('A ' + r.id + ' ' + adjEnemy.id);
      continue;
    }
    const cell = state.memory[r.x + ',' + r.y];
    const cap = state.cargoCap(r);
    if (r.cargo >= cap) {
      // Move toward vault
      const best = dirs
        .map(([d, dx, dy]) => ({ d, nx: r.x + dx, ny: r.y + dy }))
        .filter(p => p.nx >= 0 && p.ny >= 0 && p.nx < state.width && p.ny < state.height && (state.memory[p.nx + ',' + p.ny]?.type ?? '.') !== '#')
        .sort((a, b) => dist({ x: a.nx, y: a.ny }, vault) - dist({ x: b.nx, y: b.ny }, vault))[0];
      if (best && !r.stuck) cmds.push('M ' + r.id + ' ' + best.d);
    } else if (cell && cell.ore > 0 && r.cls !== 'CARRIER') {
      cmds.push('X ' + r.id);
    } else if (!r.stuck) {
      const pick = dirs[(r.id + state.turn) % 4];
      cmds.push('M ' + r.id + ' ' + pick[0]);
    }
  }
  return cmds;
}
`;

const WORKER_HARNESS = `
const UPGRADES = ['CARGO', 'DRILL', 'ARMOR', 'WEAPON', 'SENSOR'];
let _initMeta = null;
const _memory = Object.create(null);
const _portals = Object.create(null);

function _parseInit(text) {
  const lines = text.split(/\\r?\\n/).map(l => l.trim()).filter(l => l && l !== 'END');
  let i = 0;
  const [, me, P, W, H, maxTurns] = lines[i++].split(/\\s+/);
  const cfg = {};
  const cfgN = Number(lines[i++].split(/\\s+/)[1]);
  for (let k = 0; k < cfgN; k++) {
    const [key, val] = lines[i++].split(/\\s+/);
    cfg[key] = Number(val);
  }
  const vaults = {};
  const vN = Number(lines[i++].split(/\\s+/)[1]);
  for (let k = 0; k < vN; k++) {
    const [p, x, y] = lines[i++].split(/\\s+/).map(Number);
    vaults[p] = { x, y };
  }
  return { me: Number(me), numPlayers: Number(P), width: Number(W), height: Number(H), maxTurns: Number(maxTurns), cfg, vaults };
}

function _parseTurn(text) {
  const lines = text.split(/\\r?\\n/).map(l => l.trim()).filter(l => l && l !== 'END');
  let i = 0;
  const turn = Number(lines[i++].split(/\\s+/)[1]);
  const players = {};
  const pN = Number(lines[i++].split(/\\s+/)[1]);
  for (let k = 0; k < pN; k++) {
    const parts = lines[i++].split(/\\s+/).map(Number);
    const levels = {};
    UPGRADES.forEach((u, idx) => levels[u] = parts[3 + idx]);
    players[parts[0]] = { bank: parts[1], alive: parts[2] === 1, levels };
  }
  const rovers = [], myRovers = [], enemies = [];
  const rN = Number(lines[i++].split(/\\s+/)[1]);
  for (let k = 0; k < rN; k++) {
    const [id, owner, x, y, hp, cargo, cls, stuck] = lines[i++].split(/\\s+/);
    const r = { id: Number(id), owner: Number(owner), x: Number(x), y: Number(y), hp: Number(hp), cargo: Number(cargo), cls, stuck: stuck === '1' };
    rovers.push(r);
    if (r.owner === _initMeta.me) myRovers.push(r);
    else enemies.push(r);
  }
  const visibleCells = [];
  const cN = Number(lines[i++].split(/\\s+/)[1]);
  for (let k = 0; k < cN; k++) {
    const [x, y, type, ore, coins] = lines[i++].split(/\\s+/);
    const c = { x: Number(x), y: Number(y), type, ore: Number(ore), coins: Number(coins) };
    visibleCells.push(c);
    _memory[c.x + ',' + c.y] = c;
  }
  const ptN = Number(lines[i++].split(/\\s+/)[1]);
  for (let k = 0; k < ptN; k++) {
    const [ax, ay, bx, by] = lines[i++].split(/\\s+/).map(Number);
    _portals[ax + ',' + ay] = { x: bx, y: by };
    _portals[bx + ',' + by] = { x: ax, y: ay };
  }
  const warnings = [];
  const wN = Number(lines[i++].split(/\\s+/)[1]);
  for (let k = 0; k < wN; k++) warnings.push(lines[i++]);
  return {
    ..._initMeta,
    turn,
    players,
    rovers,
    myRovers,
    enemies,
    visibleCells,
    memory: _memory,
    portals: _portals,
    warnings,
    cargoCap: (r) => {
      const mult = r.cls === 'STANDARD' ? 100 : _initMeta.cfg[r.cls.toLowerCase() + '_cargo'];
      const lv = players[_initMeta.me].levels.CARGO;
      return Math.trunc(((_initMeta.cfg.base_cargo + _initMeta.cfg.up_cargo * lv) * mult) / 100);
    },
  };
}

const _logs = [];
const console = {
  log: (...a) => _logs.push(a.map(String).join(' ')),
  warn: (...a) => _logs.push(a.map(String).join(' ')),
  error: (...a) => _logs.push('[err] ' + a.map(String).join(' ')),
};
`;

const WORKER_FOOTER = `
self.onmessage = (ev) => {
  const msg = ev.data;
  _logs.length = 0;
  try {
    if (msg.type === 'init') {
      _initMeta = _parseInit(msg.initText);
      if (typeof onInit === 'function') onInit(msg.initText, _initMeta);
      self.postMessage({ id: msg.id, ok: true, logs: _logs.splice(0) });
    } else if (msg.type === 'turn') {
      let out = '';
      if (typeof onTurn === 'function') {
        out = String(onTurn(msg.frameText) ?? '');
      } else if (typeof decide === 'function') {
        const st = _parseTurn(msg.frameText);
        const res = decide(st);
        out = Array.isArray(res) ? msg.turn + ';' + res.join(';') : String(res ?? '');
      } else {
        throw new Error('JS bot must define either decide(state) or onTurn(turnText)');
      }
      self.postMessage({ id: msg.id, ok: true, commandLine: out, logs: _logs.splice(0) });
    }
  } catch (err) {
    self.postMessage({ id: msg.id, ok: false, error: String(err && err.message ? err.message : err), logs: _logs.splice(0) });
  }
};
`;

export class WorkerJsBot implements BotDriver {
  id = 'custom-js';
  name: string;
  private code: string;
  private worker: Worker | null = null;
  private blobUrl: string | null = null;
  private seq = 1;

  constructor(name: string, code: string) {
    this.name = name || 'Uploaded JS Bot';
    this.code = code;
  }

  private spawnWorker() {
    this.dispose();
    const src = `${WORKER_HARNESS}\n${this.code}\n${WORKER_FOOTER}`;
    const blob = new Blob([src], { type: 'text/javascript' });
    this.blobUrl = URL.createObjectURL(blob);
    this.worker = new Worker(this.blobUrl);
  }

  private callWorker(payload: Record<string, unknown>, timeoutMs: number): Promise<any> {
    return new Promise((resolve, reject) => {
      if (!this.worker) return reject(new Error('Worker not initialized'));
      const id = this.seq++;
      const timer = window.setTimeout(() => {
        cleanup();
        reject(new Error(`Timeout after ${timeoutMs}ms`));
      }, timeoutMs);

      const onMsg = (ev: MessageEvent) => {
        if (ev.data?.id !== id) return;
        cleanup();
        resolve(ev.data);
      };
      const onErr = (ev: ErrorEvent) => {
        cleanup();
        reject(new Error(ev.message || 'Worker runtime error'));
      };
      const cleanup = () => {
        window.clearTimeout(timer);
        this.worker?.removeEventListener('message', onMsg);
        this.worker?.removeEventListener('error', onErr);
      };

      this.worker.addEventListener('message', onMsg);
      this.worker.addEventListener('error', onErr);
      this.worker.postMessage({ id, ...payload });
    });
  }

  async init(initText: string, _playerIndex: number, timeoutMs: number): Promise<{ ok: boolean; error?: string; stderr?: string[] }> {
    try {
      this.spawnWorker();
      const res = await this.callWorker({ type: 'init', initText }, timeoutMs);
      if (!res.ok) return { ok: false, error: res.error, stderr: res.logs };
      return { ok: true, stderr: res.logs };
    } catch (err: any) {
      return { ok: false, error: String(err?.message ?? err) };
    }
  }

  async decide(frameText: string, turn: number, timeoutMs: number): Promise<BotTurnResult> {
    const t0 = performance.now();
    try {
      const res = await this.callWorker({ type: 'turn', frameText, turn }, timeoutMs);
      const thinkMs = Math.max(1, Math.round(performance.now() - t0));
      if (!res.ok) {
        return {
          commandLine: `${turn};`,
          thinkMs,
          stderr: [...(res.logs ?? []), `[error] ${res.error}`],
          eliminatedReason: `JS bot error: ${res.error}`,
        };
      }
      return {
        commandLine: res.commandLine,
        thinkMs,
        stderr: res.logs,
      };
    } catch (err: any) {
      const thinkMs = Math.max(1, Math.round(performance.now() - t0));
      // Restart worker on timeout so future turns can recover if strikes remain
      this.spawnWorker();
      return {
        commandLine: `${turn};`,
        thinkMs,
        timedOut: true,
        stderr: [`[timeout] ${err?.message ?? err}`],
      };
    }
  }

  dispose(): void {
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    if (this.blobUrl) {
      URL.revokeObjectURL(this.blobUrl);
      this.blobUrl = null;
    }
  }
}
