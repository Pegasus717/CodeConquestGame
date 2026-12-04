import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const port = 4179;
const testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-bridge-db-'));
const srv = spawn(process.execPath, ['--experimental-strip-types', 'server/bridge.mjs', '--serve'], {
  env: { ...process.env, PORT: String(port), DATA_DIR: testDataDir },
  stdio: ['ignore', 'pipe', 'pipe'],
});

try {
  // Wait for server listen
  let ready = false;
  for (let i = 0; i < 30; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (r.ok) {
        const j = await r.json();
        console.log('Bridge health:', j);
        ready = j.ok;
        break;
      }
    } catch {}
    await delay(150);
  }
  assert.ok(ready, 'Bridge server must respond on /api/health');

  // Verify static HTML served
  const htmlRes = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(htmlRes.status, 200);
  const html = await htmlRes.text();
  assert.ok(html.includes('Code Conquest Arena'), 'Served HTML must include title');

  // Register official Python starter bot
  const pyBotDir = 'c:/Users/raghu/Downloads/Personal/sahasraa/codeconquest/kit/code-conquest-starter-kit/Engine/starter_bots/python';
  const regRes = await fetch(`http://127.0.0.1:${port}/api/bot/local`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dirPath: pyBotDir }),
  });
  const reg = await regRes.json();
  assert.ok(reg.ok, `Register local bot failed: ${reg.error}`);
  console.log('Registered bot:', reg.bot);

  // Start session with real INIT block
  const { Game } = await import('../src/engine/game.ts');
  const g = new Game({ width: 32, height: 32 }, 2, 11);
  const startRes = await fetch(`http://127.0.0.1:${port}/api/bot/session/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ botId: reg.bot.id, initText: g.initText(1), timeoutMs: 3000 }),
  });
  const startData = await startRes.json();
  assert.ok(startData.ok, `Session start failed: ${startData.error}`);
  console.log('Bot READY reply:', startData.reply);

  // Run Turn 1
  g.turn = 1;
  const turnRes = await fetch(`http://127.0.0.1:${port}/api/bot/session/turn`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionId: startData.sessionId,
      frameText: g.frame(1),
      turn: 1,
      timeoutMs: 1000,
    }),
  });
  const turnData = await turnRes.json();
  assert.ok(turnData.ok, 'Turn 1 failed');
  assert.ok(turnData.commandLine.startsWith('1;'), `Unexpected turn reply: ${turnData.commandLine}`);
  console.log('Python starter Turn 1 commands:', turnData.commandLine, `(${turnData.thinkMs}ms)`);

  await fetch(`http://127.0.0.1:${port}/api/bot/session/stop`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId: startData.sessionId }),
  });

  // Upload & compile a C++17 bot using structured bindings (auto& [a, b]) to guard against GCC 6 fallback
  const cppCode = `
#include <iostream>
#include <map>
#include <string>
int main() {
  std::map<std::string, int> m{{"a", 1}};
  int sum = 0;
  for (auto& [k, v] : m) sum += v;
  std::string line;
  while (std::getline(std::cin, line)) {
    if (line == "END") { std::cout << "READY" << std::endl; break; }
  }
  while (std::getline(std::cin, line)) {
    if (line.rfind("TURN ", 0) == 0) {
      std::string t = line.substr(5);
      while (std::getline(std::cin, line) && line != "END") {}
      std::cout << t << ";" << std::endl;
    }
  }
  return sum > 0 ? 0 : 1;
}
`;
  const cppRes = await fetch(`http://127.0.0.1:${port}/api/bot/upload`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ filename: 'cpp17_check.cpp', kind: 'cpp', text: cppCode }),
  });
  const cppUp = await cppRes.json();
  assert.ok(cppUp.ok, `C++17 bot compile failed: ${cppUp.error}`);
  const cppStart = await (await fetch(`http://127.0.0.1:${port}/api/bot/session/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ botId: cppUp.bot.id, initText: g.initText(1), timeoutMs: 3000 }),
  })).json();
  assert.equal(cppStart.reply, 'READY', 'C++17 bot must reply READY');
  await fetch(`http://127.0.0.1:${port}/api/bot/session/stop`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId: cppStart.sessionId }),
  });

  // 3. Verify GET /api/bots lists both registered bots
  const listRes = await (await fetch(`http://127.0.0.1:${port}/api/bots`)).json();
  assert.ok(listRes.ok && listRes.bots.length >= 2, 'GET /api/bots must list registered bots');

  // 4. Verify crashing & stdin-closing bots immediately return eliminatedReason
  const badPy = `import sys\nfor l in sys.stdin:\n  if l.strip()=='END': break\nprint('READY', flush=True)\nfor l in sys.stdin:\n  if l.strip()=='END':\n    sys.stdin.close()\n    sys.exit(2)\n`;
  const badUp = await (await fetch(`http://127.0.0.1:${port}/api/bot/upload`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ filename: 'crash_bot.py', kind: 'python', text: badPy }),
  })).json();
  assert.ok(badUp.ok);
  const badStart = await (await fetch(`http://127.0.0.1:${port}/api/bot/session/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ botId: badUp.bot.id, initText: g.initText(0), timeoutMs: 3000 }),
  })).json();
  assert.ok(badStart.ok);
  const badTurn = await (await fetch(`http://127.0.0.1:${port}/api/bot/session/turn`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId: badStart.sessionId, frameText: g.frame(0), turn: 1, timeoutMs: 1000 }),
  })).json();
  assert.ok(badTurn.eliminatedReason, 'Crashing / stdin-closing bot must report eliminatedReason');

  // 5. Verify slow bot reports timedOut without dying until 4th strike
  const slowPy = `import sys, time\nfor l in sys.stdin:\n  if l.strip()=='END': break\nprint('READY', flush=True)\nwhile True: time.sleep(0.5)\n`;
  const slowUp = await (await fetch(`http://127.0.0.1:${port}/api/bot/upload`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ filename: 'slow_bot.py', kind: 'python', text: slowPy }),
  })).json();
  const slowStart = await (await fetch(`http://127.0.0.1:${port}/api/bot/session/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ botId: slowUp.bot.id, initText: g.initText(0), timeoutMs: 3000 }),
  })).json();
  const slowTurn = await (await fetch(`http://127.0.0.1:${port}/api/bot/session/turn`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId: slowStart.sessionId, frameText: g.frame(0), turn: 1, timeoutMs: 120 }),
  })).json();
  assert.equal(slowTurn.timedOut, true, 'Slow bot must report timedOut=true');
  await fetch(`http://127.0.0.1:${port}/api/bot/session/stop`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId: slowStart.sessionId }),
  });

  // 6. Test named .js upload + shared DB persistence across server restarts
  const jsUp = await (await fetch(`http://127.0.0.1:${port}/api/bot/upload`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      filename: 'custom.js',
      name: 'Shared JS Champion',
      kind: 'js',
      text: 'function decide() { return []; }',
    }),
  })).json();
  assert.ok(jsUp.ok && jsUp.bot.name === 'Shared JS Champion' && jsUp.bot.kind === 'js');

  srv.kill('SIGTERM');
  await delay(300);

  // Restart server against same DATA_DIR to verify persistent database
  const port2 = 4180;
  const srv2 = spawn(process.execPath, ['--experimental-strip-types', 'server/bridge.mjs', '--serve'], {
    env: { ...process.env, PORT: String(port2), DATA_DIR: testDataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    let ok2 = false;
    for (let i = 0; i < 30; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${port2}/api/health`);
        if (r.ok) {
          ok2 = true;
          break;
        }
      } catch {}
      await delay(150);
    }
    assert.ok(ok2, 'Restarted bridge server must come up cleanly');
    const persisted = await (await fetch(`http://127.0.0.1:${port2}/api/bots`)).json();
    assert.ok(persisted.bots.some(b => b.name === 'Shared JS Champion' && b.jsCode), 'JS bot must persist across restarts');
    assert.ok(persisted.bots.some(b => b.id === cppUp.bot.id), 'Compiled C++17 bot must persist across restarts');
  } finally {
    srv2.kill('SIGTERM');
  }

  console.log('Bridge + Python + C++17 + shared persistent DB + crash/EPIPE/timeout checks: PASSED.');
} finally {
  srv.kill('SIGTERM');
  fs.rmSync(testDataDir, { recursive: true, force: true });
}
