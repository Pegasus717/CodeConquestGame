import type { BotDriver, BotTurnResult } from './botInterface.ts';

export interface BridgeHealth {
  ok: boolean;
  bridgeVersion?: number;
  platform?: string;
  pythonCmd?: string | null;
  hasMake?: boolean;
  hasGpp?: boolean;
  gppVersion?: string | null;
  gppCmd?: string | null;
  port?: number;
  serveDist?: boolean;
  lanIps?: string[];
}

export interface UploadedBotInfo {
  id: string;
  name: string;
  cmd: string;
}

export async function checkBridgeHealth(): Promise<BridgeHealth> {
  try {
    const res = await fetch('/api/health');
    if (!res.ok) return { ok: false };
    return await res.json();
  } catch {
    return { ok: false };
  }
}

export async function fetchUploadedBots(): Promise<UploadedBotInfo[]> {
  try {
    const res = await fetch('/api/bots');
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data.bots) ? data.bots : [];
  } catch {
    return [];
  }
}

export async function uploadNativeBotFile(file: File): Promise<{ id: string; name: string; cmd: string }> {
  const lower = file.name.toLowerCase();
  let payload: Record<string, string>;
  if (lower.endsWith('.zip')) {
    const buf = await file.arrayBuffer();
    const bytes = new Uint8Array(buf);
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    payload = { filename: file.name, kind: 'zip', contentBase64: btoa(bin) };
  } else {
    const text = await file.text();
    payload = {
      filename: file.name,
      kind: lower.endsWith('.cpp') ? 'cpp' : 'python',
      text,
    };
  }
  const res = await fetch('/api/bot/upload', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || 'Upload failed');
  return data.bot;
}

export async function registerLocalBotDir(dirPath: string): Promise<{ id: string; name: string; cmd: string }> {
  const res = await fetch('/api/bot/local', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dirPath }),
  });
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || 'Failed to register local bot folder');
  return data.bot;
}

export class BridgeBot implements BotDriver {
  id: string;
  name: string;
  private botId: string;
  private sessionId: string | null = null;

  constructor(botId: string, name: string) {
    this.id = `native:${botId}`;
    this.botId = botId;
    this.name = name;
  }

  async init(initText: string, _playerIndex: number, timeoutMs: number): Promise<{ ok: boolean; error?: string; stderr?: string[] }> {
    this.dispose();
    const res = await fetch('/api/bot/session/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ botId: this.botId, initText, timeoutMs }),
    });
    const data = await res.json();
    if (!data.ok) return { ok: false, error: data.error, stderr: data.stderr };
    this.sessionId = data.sessionId;
    return { ok: true, stderr: data.stderr };
  }

  async decide(frameText: string, turn: number, timeoutMs: number): Promise<BotTurnResult> {
    if (!this.sessionId) {
      return { commandLine: `${turn};`, thinkMs: 0, eliminatedReason: 'Bot session not started' };
    }
    const res = await fetch('/api/bot/session/turn', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: this.sessionId, frameText, turn, timeoutMs }),
    });
    const data = await res.json();
    return {
      commandLine: data.commandLine ?? `${turn};`,
      thinkMs: data.thinkMs ?? 0,
      stderr: data.stderr,
      timedOut: data.timedOut,
      eliminatedReason: data.eliminatedReason,
    };
  }

  dispose(): void {
    if (this.sessionId) {
      const sid = this.sessionId;
      this.sessionId = null;
      fetch('/api/bot/session/stop', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: sid }),
      }).catch(() => {});
    }
  }
}
