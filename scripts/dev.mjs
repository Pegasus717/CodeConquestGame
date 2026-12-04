import { spawn } from 'node:child_process';
import path from 'node:path';

const isWin = process.platform === 'win32';
const viteBin = path.resolve(process.cwd(), 'node_modules', '.bin', isWin ? 'vite.cmd' : 'vite');

const bridge = spawn(process.execPath, ['--experimental-strip-types', 'server/bridge.mjs'], { stdio: 'inherit' });
const vite = spawn(viteBin, [], { stdio: 'inherit', shell: isWin });

function killTree(child) {
  if (!child || !child.pid) return;
  try {
    if (isWin) {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      child.kill('SIGTERM');
    }
  } catch {}
}

let stopping = false;
function shutdown() {
  if (stopping) return;
  stopping = true;
  killTree(bridge);
  killTree(vite);
  setTimeout(() => process.exit(0), 200);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('exit', shutdown);
vite.on('exit', shutdown);
bridge.on('exit', shutdown);
