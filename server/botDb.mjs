import fs from 'node:fs';
import path from 'node:path';

export function sanitizeBotName(raw, fallback = 'Unnamed Bot') {
  const cleaned = String(raw ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 48);
  return cleaned || String(fallback).trim().slice(0, 48) || 'Unnamed Bot';
}

export class BotDatabase {
  constructor(dataDir) {
    this.dataDir = path.resolve(dataDir);
    this.botsRoot = path.join(this.dataDir, 'bots');
    this.dbFile = path.join(this.dataDir, 'bots.json');
    this.records = new Map();
    fs.mkdirSync(this.botsRoot, { recursive: true });
    this.load();
  }

  botDir(botId) {
    return path.join(this.botsRoot, botId);
  }

  load() {
    if (!fs.existsSync(this.dbFile)) return;
    try {
      const raw = fs.readFileSync(this.dbFile, 'utf8');
      const parsed = JSON.parse(raw);
      const list = Array.isArray(parsed?.bots) ? parsed.bots : [];
      for (const b of list) {
        if (!b || typeof b.id !== 'string' || typeof b.name !== 'string') continue;
        if (b.kind !== 'js') {
          if (!b.dir || !fs.existsSync(b.dir)) continue;
        }
        this.records.set(b.id, {
          id: b.id,
          name: sanitizeBotName(b.name),
          kind: b.kind || 'zip',
          cmd: Array.isArray(b.cmd) ? b.cmd : [],
          dir: b.dir || null,
          jsCode: typeof b.jsCode === 'string' ? b.jsCode : undefined,
          createdAt: typeof b.createdAt === 'number' ? b.createdAt : Date.now(),
        });
      }
    } catch (err) {
      console.error('[botDb] Failed to read bots.json, starting fresh:', err.message);
    }
  }

  persist() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const payload = JSON.stringify({ version: 1, bots: Array.from(this.records.values()) }, null, 2);
    const tmp = `${this.dbFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, payload, 'utf8');
    fs.renameSync(tmp, this.dbFile);
  }

  add(record) {
    const entry = {
      id: record.id,
      name: sanitizeBotName(record.name),
      kind: record.kind,
      cmd: Array.isArray(record.cmd) ? record.cmd : [],
      dir: record.dir || null,
      jsCode: typeof record.jsCode === 'string' ? record.jsCode : undefined,
      createdAt: typeof record.createdAt === 'number' ? record.createdAt : Date.now(),
    };
    this.records.set(entry.id, entry);
    this.persist();
    return entry;
  }

  get(botId) {
    return this.records.get(botId);
  }

  count() {
    return this.records.size;
  }

  listPublic() {
    return Array.from(this.records.values())
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(b => ({
        id: b.id,
        name: b.name,
        kind: b.kind,
        cmd: b.kind === 'js' ? 'in-browser .js' : Array.isArray(b.cmd) ? b.cmd.join(' ') : String(b.cmd || ''),
        createdAt: b.createdAt,
        jsCode: b.jsCode,
      }));
  }
}
