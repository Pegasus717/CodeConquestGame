---
title: Code Conquest Arena
emoji: 🚀
colorFrom: blue
colorTo: indigo
sdk: docker
app_port: 4175
pinned: false
---

# Code Conquest Arena (Shaastra 2027)

Interactive, cross-platform web simulator and manual strategy arena for **Code Conquest (Shaastra 2027)**, featuring the **exact official Code Conquest visual theme, canvas sprites, 11-step C++17 turn engine**, **remote 2-player rooms**, and **uploaded bot execution**.

## Quick Start (Windows, macOS, Linux)

Requires **Node.js 22+**.

```sh
npm install
npm run dev
```

Open **http://localhost:5173** in your browser (`npm run dev` runs both the Vite web app and the cross-OS bot & multiplayer server on port `4175`).

Or build & serve everything from one process (also exposes your LAN URL so remote teammates on the same network or via tunnel can join directly):
```sh
npm run build
npm start
```

## Live Public Deployment (No Login + Shared Bot Database)

Anyone opening the live URL gets open access without accounts/login. Every uploaded `.zip`, `.py`, `.cpp`, or `.js` bot (with its custom display name) is stored on the server in `DATA_DIR` (`./data` locally, `/app/data` in Docker) so any visitor can pick and pit any uploaded bots against each other.

- **Docker (works on Render, Railway, Fly.io, DigitalOcean, VPS)**:
  Included `Dockerfile` installs `Node 22`, `python3`, `g++`, and `make`, builds the frontend, and serves `http://0.0.0.0:4175`. Mount a persistent volume at `/app/data` (`DATA_DIR=/app/data`) so uploaded bots survive deploys.
- **Render 1-Click Blueprint**:
  Included `render.yaml` deploys automatically from GitHub using `Dockerfile` with health check `/api/health`.
- **Docker CLI**:
  ```sh
  docker build -t code-conquest-arena .
  docker run -d -p 4175:4175 -v cc-bot-db:/app/data code-conquest-arena
  ```

## Game Modes

1. **Remote 2-Player Room (`Remote 2P Room`)**:
   - Create a room in **Match Setup -> Remote 2P Room** to get a 6-character code and shareable `?room=CODE` URL.
   - Server holds the authoritative `Game` instance, sends **strict per-player Fog-of-War snapshots** over Server-Sent Events (SSE), synchronizes lock-ins, supports optional per-turn auto-submit countdowns, handles browser refreshes via `sessionStorage` tokens, and unlocks the full replay at match end.
2. **Human vs Uploaded Bot / Built-in Bot**:
   - Upload a Shaastra `.zip` submission (`bot.cmd` + sources; Rule U1 limits enforced & auto-compiled via `make`/`g++`), a `.py` file, a `.cpp` file, or link a local bot directory.
   - Also includes in-browser `.js` Web Worker bots and 4 built-in strategies (`Starter Bot`, `Eco Pipeline`, `Vault Raider`, `Bounty Hunter`).
3. **2P Local Hotseat / Bot vs Bot / Replay Takeover**:
   - Play locally with optional Fog-of-War handoff shields, watch AI vs AI matches with the **Bank Race** chart and **Turn Events** feed, or drop any `replay.json` and click **Take Over Manually** at any turn.

## Manual Play Controls

- **Left-Click tile / rover**: Select rover or contextually Move / Attack / Mine / Transfer
- **Right-Click any tile**: Set multi-turn BFS Waypoint avoiding rocks & revealed mines
- **`W A S D` / Arrow Keys**: Move selected rover `N / W / S / E`
- **`M`**: Mine ore on current tile (`X <id>`)
- **`F`**: Toggle Attack target mode (`A <id> <target>`)
- **`X`**: Toggle Transfer cargo mode (`T <id> <target>`)
- **`Q`**: Scout Scan (`R <id>`, radius 6 mine reveal)
- **`E`**: Toggle Auto-Mine loop (mine nearest ore & return to vault)
- **`R`**: Clear queued order
- **`Tab`**: Cycle rovers
- **`Enter` / `Space`**: Lock & Submit Turn

## Verification Suite

```sh
npm run build
npm run test:engine
npm run test:bridge
npm run test:multiplayer
```
