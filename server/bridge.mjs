import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import JSZip from 'jszip';
import { RoomManager } from './rooms.mjs';
import { BotDatabase, sanitizeBotName } from './botDb.mjs';

const PORT = Number(process.env.PORT || 4175);
const HOST = process.env.HOST || '0.0.0.0';
const DIST_DIR = path.resolve(process.cwd(), 'dist');
const SERVE_DIST = process.argv.includes('--serve') || (process.env.NODE_ENV === 'production' && fs.existsSync(path.join(DIST_DIR, 'index.html')));
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(process.cwd(), 'data'));
const MAX_STDOUT_BYTES = 2 * 1024 * 1024;
const SESSION_IDLE_MS = 15 * 60 * 1000;
const roomManager = new RoomManager();
const botDb = new BotDatabase(DATA_DIR);

function getLanIps() {
  const ips = [];
  const ifaces = os.networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    for (const info of entries || []) {
      if (info && info.family === 'IPv4' && !info.internal) ips.push(info.address);
    }
  }
  return ips;
}

function detectCommand(cmds) {
  for (const c of cmds) {
    const res = spawnSync(c, ['--version'], { stdio: 'ignore', timeout: 2000 });
    if (res.status === 0) return c;
  }
  return null;
}

function detectModernCppCompiler() {
  const candidates = new Set();
  if (process.platform === 'win32') {
    for (const p of [
      'C:\\msys64\\ucrt64\\bin\\g++.exe',
      'C:\\msys64\\mingw64\\bin\\g++.exe',
      'C:\\msys64\\clang64\\bin\\clang++.exe',
      'C:\\mingw64\\bin\\g++.exe',
      'C:\\Program Files\\LLVM\\bin\\clang++.exe',
    ]) {
      if (fs.existsSync(p)) candidates.add(p);
    }
    for (const tool of ['g++', 'clang++']) {
      const w = spawnSync('where.exe', [tool], { encoding: 'utf8', timeout: 2000 });
      if (w.status === 0 && w.stdout) {
        for (const line of w.stdout.split(/\r?\n/)) {
          const t = line.trim();
          if (t) candidates.add(t);
        }
      }
    }
  } else {
    for (const tool of ['g++', 'clang++']) {
      const w = spawnSync('which', ['-a', tool], { encoding: 'utf8', timeout: 2000 });
      if (w.status === 0 && w.stdout) {
        for (const line of w.stdout.split(/\r?\n/)) {
          const t = line.trim();
          if (t) candidates.add(t);
        }
      }
    }
  }
  candidates.add('g++');
  candidates.add('clang++');

  let best = null;
  for (const cmd of candidates) {
    const res = spawnSync(cmd, ['--version'], { encoding: 'utf8', timeout: 2000 });
    if (res.status !== 0) continue;
    const out = `${res.stdout || ''}\n${res.stderr || ''}`;
    const m = out.match(/(\d+)\.(\d+)(?:\.(\d+))?/);
    const major = m ? Number.parseInt(m[1], 10) : 0;
    const minor = m ? Number.parseInt(m[2], 10) : 0;
    const isClang = /clang/i.test(out);
    const score = major * 100 + minor + (cmd.toLowerCase().includes('ucrt64') ? 5 : 0);
    if (!best || score > best.score) {
      best = { cmd, major, minor, isClang, score };
    }
  }
  return best;
}

const PYTHON_CMD = detectCommand(process.platform === 'win32' ? ['python', 'python3', 'py'] : ['python3', 'python']);
const HAS_MAKE = Boolean(detectCommand(['make', 'mingw32-make']));
const GPP_INFO = detectModernCppCompiler();
const GPP_CMD = GPP_INFO?.cmd ?? null;
const HAS_GPP = Boolean(GPP_CMD);

function envWithCompiler() {
  if (!GPP_CMD || !path.isAbsolute(GPP_CMD)) return { ...process.env, PYTHONUNBUFFERED: '1' };
  const binDir = path.dirname(GPP_CMD);
  const sep = process.platform === 'win32' ? ';' : ':';
  return {
    ...process.env,
    PYTHONUNBUFFERED: '1',
    PATH: `${binDir}${sep}${process.env.PATH || ''}`,
  };
}

function compileCppSources(dir, cppFiles, outExe) {
  if (!GPP_CMD) throw new Error('No C++17 compiler (g++/clang++) found on this machine');
  const env = envWithCompiler();
  const baseArgs = ['-O2', '-std=c++17', ...cppFiles, '-o', outExe];
  if (process.platform === 'win32' && !GPP_INFO?.isClang) {
    const staticTry = spawnSync(GPP_CMD, [...baseArgs, '-static', '-static-libgcc', '-static-libstdc++'], {
      cwd: dir,
      env,
      encoding: 'utf8',
      timeout: 30000,
    });
    if (staticTry.status === 0) return;
  }
  const build = spawnSync(GPP_CMD, baseArgs, {
    cwd: dir,
    env,
    encoding: 'utf8',
    timeout: 30000,
  });
  if (build.status !== 0) {
    const hint = GPP_INFO && GPP_INFO.major < 7 ? `\n(Note: detected GCC ${GPP_INFO.major}.${GPP_INFO.minor} lacks full C++17; install GCC 8+ / MSYS2)` : '';
    throw new Error(`Compile failed (${GPP_CMD} ${GPP_INFO ? `v${GPP_INFO.major}.${GPP_INFO.minor}` : ''}):\n${build.stderr || build.stdout}${hint}`);
  }
}

const sessions = new Map(); // sessionId -> { proc, stdoutBuf, lines, stderrLines, deadReason, waiters, lastActivity }

setInterval(() => {
  const cutoff = Date.now() - SESSION_IDLE_MS;
  for (const [sid, sess] of sessions.entries()) {
    if ((sess.lastActivity ?? 0) < cutoff) {
      stopSession(sid);
    }
  }
}, 60 * 1000).unref();

function splitCmdLine(line) {
  const parts = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        parts.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (cur) parts.push(cur);
  return parts;
}

function readBotCmd(dir) {
  const cmdPath = path.join(dir, 'bot.cmd');
  if (!fs.existsSync(cmdPath)) throw new Error('bot.cmd missing in bot directory');
  const lines = fs.readFileSync(cmdPath, 'utf8').split(/\r?\n/);
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const parts = splitCmdLine(trimmed);
    if (parts.length > 0) return parts;
  }
  throw new Error('bot.cmd is empty');
}

function resolveExecutable(parts, dir) {
  const cmd = [...parts];
  if (cmd[0] === 'python3' || cmd[0] === 'python') {
    if (PYTHON_CMD) cmd[0] = PYTHON_CMD;
  }
  if ((cmd[0] === './bot' || cmd[0] === 'bot') && process.platform === 'win32') {
    if (fs.existsSync(path.join(dir, 'bot.exe'))) cmd[0] = path.join(dir, 'bot.exe');
  } else if (cmd[0].startsWith('./') || cmd[0].startsWith('.\\')) {
    const rel = path.join(dir, cmd[0].slice(2));
    if (fs.existsSync(rel)) cmd[0] = rel;
  }
  return cmd;
}

function readJsonBody(req, maxBytes = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  res.end(body);
}

async function handleUploadZip(filename, buf, customName) {
  if (buf.length > 1024 * 1024) throw new Error('Zip exceeds 1 MB limit (Rule U1)');
  const zip = await JSZip.loadAsync(buf);
  const entries = Object.values(zip.files).filter(f => !f.dir);
  if (entries.length === 0) throw new Error('Zip archive is empty');
  if (entries.length > 50) throw new Error(`Too many files (${entries.length} > 50, Rule U1)`);

  let totalUnzipped = 0;
  const relPaths = [];
  for (const entry of entries) {
    const clean = entry.name.replace(/\\/g, '/');
    if (clean.startsWith('/') || clean.includes('..')) throw new Error(`Unsafe path in zip: ${entry.name}`);
    const data = await entry.async('nodebuffer');
    totalUnzipped += data.length;
    if (totalUnzipped > 2 * 1024 * 1024) throw new Error('Unzipped size exceeds 2 MB limit (Rule U1)');
    relPaths.push({ clean, data });
  }

  // Strip single top-level wrapper folder if present
  const firstSegs = new Set(relPaths.map(r => (r.clean.includes('/') ? r.clean.split('/')[0] : '')));
  const stripPrefix = firstSegs.size === 1 && !firstSegs.has('') ? Array.from(firstSegs)[0] + '/' : '';

  const botId = randomUUID();
  const dir = botDb.botDir(botId);
  fs.mkdirSync(dir, { recursive: true });

  try {
    for (const item of relPaths) {
      const rel = stripPrefix ? item.clean.slice(stripPrefix.length) : item.clean;
      if (!rel) continue;
      const dest = path.join(dir, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, item.data);
    }

    // Check whether a binary appropriate for this OS already exists, else build from source
    const outExe = process.platform === 'win32' ? 'bot.exe' : 'bot';
    const hasNativeBinary = process.platform === 'win32'
      ? fs.existsSync(path.join(dir, 'bot.exe'))
      : fs.existsSync(path.join(dir, 'bot'));

    if (!hasNativeBinary) {
      const makefile = path.join(dir, 'Makefile');
      const cppList = fs.readdirSync(dir).filter(f => f.toLowerCase().endsWith('.cpp'));
      if (fs.existsSync(makefile) && HAS_MAKE) {
        const makeCmd = detectCommand(['make', 'mingw32-make']);
        const makeArgs = GPP_CMD ? [`CXX=${GPP_CMD}`] : [];
        const build = spawnSync(makeCmd, makeArgs, { cwd: dir, env: envWithCompiler(), encoding: 'utf8', timeout: 30000 });
        if (build.status !== 0 && cppList.length > 0 && HAS_GPP) {
          compileCppSources(dir, cppList.includes('bot.cpp') ? ['bot.cpp'] : cppList, outExe);
        } else if (build.status !== 0) {
          throw new Error(`make failed: ${build.stderr || build.stdout}`);
        }
      } else if (cppList.length > 0 && HAS_GPP) {
        compileCppSources(dir, cppList.includes('bot.cpp') ? ['bot.cpp'] : cppList, outExe);
      }
    }

    if (!fs.existsSync(path.join(dir, 'bot.cmd'))) {
      if (fs.existsSync(path.join(dir, outExe))) {
        fs.writeFileSync(path.join(dir, 'bot.cmd'), process.platform === 'win32' ? 'bot.exe\n' : './bot\n', 'utf8');
      } else if (fs.existsSync(path.join(dir, 'bot.py')) && PYTHON_CMD) {
        fs.writeFileSync(path.join(dir, 'bot.cmd'), `${PYTHON_CMD} bot.py\n`, 'utf8');
      }
    }

    const cmd = readBotCmd(dir);
    return botDb.add({
      id: botId,
      name: sanitizeBotName(customName, filename.replace(/\.zip$/i, '')),
      kind: 'zip',
      cmd,
      dir,
      createdAt: Date.now(),
    });
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

function handleUploadSingleFile(filename, text, kind, customName) {
  const lower = filename.toLowerCase();
  if (kind === 'js' || lower.endsWith('.js')) {
    if (text.length > 512 * 1024) throw new Error('JS bot file exceeds 512 KB limit');
    const botId = randomUUID();
    return botDb.add({
      id: botId,
      name: sanitizeBotName(customName, filename.replace(/\.js$/i, '')),
      kind: 'js',
      cmd: [],
      dir: null,
      jsCode: text,
      createdAt: Date.now(),
    });
  }

  const botId = randomUUID();
  const dir = botDb.botDir(botId);
  fs.mkdirSync(dir, { recursive: true });

  try {
    let resolvedKind = 'python';
    if (kind === 'python' || lower.endsWith('.py')) {
      if (!PYTHON_CMD) throw new Error('Python not found on this machine');
      fs.writeFileSync(path.join(dir, 'bot.py'), text, 'utf8');
      fs.writeFileSync(path.join(dir, 'bot.cmd'), `${PYTHON_CMD} bot.py\n`, 'utf8');
      resolvedKind = 'python';
    } else if (kind === 'cpp' || lower.endsWith('.cpp')) {
      if (!HAS_GPP) throw new Error('g++/clang++ not found on this machine');
      fs.writeFileSync(path.join(dir, 'bot.cpp'), text, 'utf8');
      const outExe = process.platform === 'win32' ? 'bot.exe' : 'bot';
      compileCppSources(dir, ['bot.cpp'], outExe);
      fs.writeFileSync(path.join(dir, 'bot.cmd'), process.platform === 'win32' ? 'bot.exe\n' : './bot\n', 'utf8');
      resolvedKind = 'cpp';
    } else {
      throw new Error('Unsupported file type (expected .zip, .py, .cpp, or .js)');
    }

    const cmd = readBotCmd(dir);
    return botDb.add({
      id: botId,
      name: sanitizeBotName(customName, filename.replace(/\.(py|cpp)$/i, '')),
      kind: resolvedKind,
      cmd,
      dir,
      createdAt: Date.now(),
    });
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

function spawnSession(bot) {
  const argv = resolveExecutable(bot.cmd, bot.dir);
  const proc = spawn(argv[0], argv.slice(1), {
    cwd: bot.dir,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: envWithCompiler(),
  });

  const sess = {
    id: randomUUID(),
    bot,
    proc,
    stdoutBuf: '',
    lines: [],
    stderrLines: [],
    deadReason: null,
    waiters: [],
    lastActivity: Date.now(),
  };

  const notify = () => {
    while (sess.waiters.length > 0 && (sess.lines.length > 0 || sess.deadReason)) {
      const w = sess.waiters.shift();
      w();
    }
  };

  proc.stdin.on('error', err => {
    if (!sess.deadReason) {
      sess.deadReason = err?.code === 'EPIPE' ? 'stopped reading input (EPIPE)' : `stdin error: ${err?.message || 'broken pipe'}`;
    }
    notify();
  });

  proc.stdin.on('close', () => {
    if (!sess.deadReason && !sess.proc.killed) {
      sess.deadReason = 'stopped reading input (stdin closed)';
    }
    notify();
  });

  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', chunk => {
    sess.stdoutBuf += chunk;
    if (sess.stdoutBuf.length > MAX_STDOUT_BYTES) {
      sess.deadReason = 'stdout exceeded 2 MB limit without newline';
      try { proc.kill('SIGKILL'); } catch {}
      notify();
      return;
    }
    let nl;
    while ((nl = sess.stdoutBuf.indexOf('\n')) >= 0) {
      const line = sess.stdoutBuf.slice(0, nl).replace(/\r$/, '');
      sess.stdoutBuf = sess.stdoutBuf.slice(nl + 1);
      sess.lines.push(line);
    }
    notify();
  });

  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', chunk => {
    for (const l of chunk.split(/\r?\n/)) {
      if (l) sess.stderrLines.push(l);
    }
    if (sess.stderrLines.length > 200) sess.stderrLines.splice(0, sess.stderrLines.length - 200);
  });

  proc.on('error', err => {
    sess.deadReason = `spawn error: ${err.message}`;
    notify();
  });

  proc.on('exit', (code, sig) => {
    if (!sess.deadReason) {
      sess.deadReason = sig ? `killed by ${sig}` : `exited with code ${code}`;
    }
    notify();
  });

  sessions.set(sess.id, sess);
  return sess;
}

function nextLine(sess, timeoutMs) {
  return new Promise((resolve, reject) => {
    if (sess.lines.length > 0) return resolve(sess.lines.shift());
    if (sess.deadReason) return reject(new Error(sess.deadReason));

    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      const idx = sess.waiters.indexOf(onReady);
      if (idx >= 0) sess.waiters.splice(idx, 1);
      reject(new Error('TIMEOUT'));
    }, timeoutMs);

    const onReady = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (sess.lines.length > 0) resolve(sess.lines.shift());
      else reject(new Error(sess.deadReason || 'EOF'));
    };
    sess.waiters.push(onReady);
  });
}

function stopSession(sessionId) {
  const sess = sessions.get(sessionId);
  if (!sess) return;
  sessions.delete(sessionId);
  const pid = sess.proc.pid;
  try {
    sess.proc.kill('SIGTERM');
    setTimeout(() => {
      try {
        if (!sess.proc.killed) {
          if (process.platform === 'win32' && pid) {
            spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
          } else {
            sess.proc.kill('SIGKILL');
          }
        }
      } catch {}
    }, 300);
  } catch {}
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    res.end();
    return;
  }

  const url = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);

  try {
    if (req.method === 'GET' && url.pathname === '/api/health') {
      const lanIps = getLanIps();
      return sendJson(res, 200, {
        ok: true,
        bridgeVersion: 2,
        platform: process.platform,
        pythonCmd: PYTHON_CMD,
        hasMake: HAS_MAKE,
        hasGpp: HAS_GPP,
        gppVersion: GPP_INFO ? `${GPP_INFO.major}.${GPP_INFO.minor}` : null,
        gppCmd: GPP_CMD,
        port: PORT,
        serveDist: SERVE_DIST,
        persistentDataDir: DATA_DIR,
        botCount: botDb.count(),
        lanIps,
      });
    }

    if (req.method === 'GET' && url.pathname === '/api/bots') {
      return sendJson(res, 200, { ok: true, bots: botDb.listPublic() });
    }

    // ---------- Remote 2P Multiplayer Rooms ----------
    if (req.method === 'POST' && url.pathname === '/api/room/create') {
      const body = await readJsonBody(req);
      const created = roomManager.createRoom({
        playerName: body.playerName,
        mapConfig: body.mapConfig || {},
        numPlayers: body.numPlayers || 2,
        seed: body.seed,
        turnTimerSec: body.turnTimerSec || 0,
      });
      return sendJson(res, 200, { ok: true, ...created });
    }

    const roomMatch = url.pathname.match(/^\/api\/room\/([A-Za-z0-9]{4,12})\/(join|state|events|submit|rematch)$/);
    if (roomMatch) {
      const [, code, action] = roomMatch;
      try {
        if (req.method === 'POST' && action === 'join') {
          const body = await readJsonBody(req);
          const joined = roomManager.joinRoom(code, {
            playerName: body.playerName,
            spectator: Boolean(body.spectator),
            preferredSeat: body.preferredSeat ?? null,
          });
          return sendJson(res, 200, { ok: true, ...joined });
        }
        if (req.method === 'GET' && action === 'state') {
          const token = url.searchParams.get('token') || '';
          const snapshot = roomManager.getSnapshot(code, token);
          return sendJson(res, 200, { ok: true, snapshot });
        }
        if (req.method === 'GET' && action === 'events') {
          const token = url.searchParams.get('token') || '';
          roomManager.attachSse(code, token, res);
          return;
        }
        if (req.method === 'POST' && action === 'submit') {
          const body = await readJsonBody(req);
          const result = roomManager.submitTurn(code, body.token || '', {
            turn: body.turn,
            commandLine: body.commandLine || '',
            upgrade: body.upgrade ?? -1,
            spawn: body.spawn ?? -1,
            acts: body.acts || {},
            lock: body.lock !== false,
          });
          return sendJson(res, 200, { ok: true, ...result });
        }
        if (req.method === 'POST' && action === 'rematch') {
          const body = await readJsonBody(req);
          const result = roomManager.rematch(code, body.token || '', {
            swapSeats: Boolean(body.swapSeats),
            newSeed: body.newSeed ?? null,
          });
          return sendJson(res, 200, { ok: true, ...result });
        }
      } catch (roomErr) {
        const msg = roomErr?.message || String(roomErr);
        const status = msg.includes('not found') ? 404 : msg.includes('token') ? 403 : 400;
        return sendJson(res, status, { ok: false, error: msg });
      }
    }

    if (req.method === 'POST' && url.pathname === '/api/bot/upload') {
      const body = await readJsonBody(req);
      let bot;
      if (body.kind === 'zip' || String(body.filename || '').toLowerCase().endsWith('.zip')) {
        const buf = Buffer.from(body.contentBase64 || '', 'base64');
        bot = await handleUploadZip(body.filename || 'bot.zip', buf, body.name);
      } else {
        bot = handleUploadSingleFile(body.filename || 'bot.py', body.text || '', body.kind || '', body.name);
      }
      return sendJson(res, 200, {
        ok: true,
        bot: {
          id: bot.id,
          name: bot.name,
          kind: bot.kind,
          cmd: bot.kind === 'js' ? 'in-browser .js' : bot.cmd.join(' '),
          createdAt: bot.createdAt,
          jsCode: bot.jsCode,
        },
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/bot/local') {
      const body = await readJsonBody(req);
      const dir = path.resolve(String(body.dirPath || ''));
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
        return sendJson(res, 400, { ok: false, error: `Directory not found: ${dir}` });
      }
      const cmd = readBotCmd(dir);
      const id = randomUUID();
      const bot = botDb.add({
        id,
        name: sanitizeBotName(body.name, path.basename(dir)),
        kind: 'local',
        cmd,
        dir,
        createdAt: Date.now(),
      });
      return sendJson(res, 200, {
        ok: true,
        bot: { id: bot.id, name: bot.name, kind: bot.kind, cmd: bot.cmd.join(' '), dir: bot.dir, createdAt: bot.createdAt },
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/bot/session/start') {
      const body = await readJsonBody(req);
      const bot = botDb.get(body.botId);
      if (!bot) return sendJson(res, 404, { ok: false, error: 'Unknown botId' });
      if (bot.kind === 'js') {
        return sendJson(res, 400, { ok: false, error: 'JS bots execute inside the browser Web Worker' });
      }
      const sess = spawnSession(bot);
      const timeoutMs = Number(body.timeoutMs || 3000);
      try {
        if (sess.deadReason) throw new Error(sess.deadReason);
        if (!sess.proc.stdin.writable || sess.proc.stdin.destroyed || sess.proc.stdin.writableEnded) {
          sess.deadReason = 'stopped reading input';
          throw new Error(sess.deadReason);
        }
        sess.proc.stdin.write(body.initText, err => {
          if (err && !sess.deadReason) {
            sess.deadReason = err.code === 'EPIPE' ? 'stopped reading input (EPIPE)' : `stdin error: ${err.message}`;
          }
        });
        const reply = await nextLine(sess, timeoutMs);
        const stderr = sess.stderrLines.splice(0);
        return sendJson(res, 200, { ok: true, sessionId: sess.id, reply, stderr });
      } catch (err) {
        const stderr = sess.stderrLines.splice(0);
        stopSession(sess.id);
        return sendJson(res, 200, { ok: false, error: err.message, stderr });
      }
    }

    if (req.method === 'POST' && url.pathname === '/api/bot/session/turn') {
      const body = await readJsonBody(req);
      const sess = sessions.get(body.sessionId);
      if (!sess) return sendJson(res, 404, { ok: false, error: 'Session not found or terminated' });
      sess.lastActivity = Date.now();

      const turn = Number(body.turn);
      const timeoutMs = Number(body.timeoutMs || 250);
      const t0 = Date.now();
      const warnings = [];

      try {
        if (sess.deadReason) throw new Error(sess.deadReason);
        if (!sess.proc.stdin.writable || sess.proc.stdin.destroyed || sess.proc.stdin.writableEnded) {
          sess.deadReason = 'stopped reading input';
          throw new Error(sess.deadReason);
        }
        sess.proc.stdin.write(body.frameText, err => {
          if (err && !sess.deadReason) {
            sess.deadReason = err.code === 'EPIPE' ? 'stopped reading input (EPIPE)' : `stdin error: ${err.message}`;
          }
        });
        while (true) {
          const left = timeoutMs - (Date.now() - t0);
          if (left <= 0) throw new Error('TIMEOUT');
          const line = await nextLine(sess, left);
          const semi = line.indexOf(';');
          const head = semi >= 0 ? line.slice(0, semi) : line;
          const parsedTurn = /^-?\d+$/.test(head.trim()) ? Number.parseInt(head.trim(), 10) : NaN;
          if (!Number.isNaN(parsedTurn) && parsedTurn === turn) {
            const stderr = sess.stderrLines.splice(0);
            return sendJson(res, 200, {
              ok: true,
              commandLine: line,
              thinkMs: Math.max(1, Date.now() - t0),
              stderr: [...warnings, ...stderr],
            });
          } else if (!Number.isNaN(parsedTurn) && parsedTurn < turn) {
            // late answer to an earlier turn: drop
          } else {
            warnings.push(`ignored stdout line: ${line.slice(0, 60)}`);
          }
        }
      } catch (err) {
        const stderr = sess.stderrLines.splice(0);
        const thinkMs = Math.max(1, Date.now() - t0);
        if (err.message === 'TIMEOUT') {
          return sendJson(res, 200, {
            ok: true,
            commandLine: `${turn};`,
            thinkMs,
            timedOut: true,
            stderr: [...warnings, ...stderr, `[timeout] exceeded ${timeoutMs}ms`],
          });
        }
        stopSession(sess.id);
        return sendJson(res, 200, {
          ok: false,
          commandLine: `${turn};`,
          thinkMs,
          eliminatedReason: `bot ${err.message}`,
          stderr: [...warnings, ...stderr],
        });
      }
    }

    if (req.method === 'POST' && url.pathname === '/api/bot/session/stop') {
      const body = await readJsonBody(req);
      stopSession(body.sessionId);
      return sendJson(res, 200, { ok: true });
    }

    if (SERVE_DIST && req.method === 'GET') {
      let rel = url.pathname === '/' ? '/index.html' : url.pathname;
      const safePath = path.normalize(path.join(DIST_DIR, rel));
      if (safePath.startsWith(DIST_DIR) && fs.existsSync(safePath) && fs.statSync(safePath).isFile()) {
        const ext = path.extname(safePath);
        res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
        fs.createReadStream(safePath).pipe(res);
        return;
      }
      const indexFile = path.join(DIST_DIR, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        fs.createReadStream(indexFile).pipe(res);
        return;
      }
    }

    sendJson(res, 404, { ok: false, error: 'Not found' });
  } catch (err) {
    sendJson(res, 500, { ok: false, error: err?.message || String(err) });
  }
});

server.listen({ port: PORT, host: HOST, exclusive: true }, () => {
  console.log(`[bridge] Code Conquest bridge v2 listening on http://127.0.0.1:${PORT} (bind ${HOST})`);
  for (const ip of getLanIps()) {
    console.log(`[bridge] LAN URL: http://${ip}:${SERVE_DIST ? PORT : 5173}`);
  }
  console.log(`[bridge] Python=${PYTHON_CMD ?? 'none'}  make=${HAS_MAKE}  g++=${GPP_CMD ?? 'none'} (v${GPP_INFO ? `${GPP_INFO.major}.${GPP_INFO.minor}` : '?'})`);
  if (SERVE_DIST) console.log(`[bridge] Serving built site at http://127.0.0.1:${PORT}`);
});

server.on('error', err => {
  if (err && err.code === 'EADDRINUSE') {
    console.error(`[bridge] ERROR: Port ${PORT} is already in use by another process! Stop the older bridge/dev process first so the updated C++17 compiler is used.`);
    process.exit(1);
  }
  throw err;
});

function cleanupAndExit() {
  for (const id of Array.from(sessions.keys())) stopSession(id);
  for (const code of Array.from(roomManager.rooms.keys())) roomManager.destroyRoom(code);
  process.exit(0);
}

process.on('SIGINT', cleanupAndExit);
process.on('SIGTERM', cleanupAndExit);
