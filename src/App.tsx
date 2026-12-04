import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { BotDriver } from './bots/botInterface.ts';
import { BridgeBot } from './bots/bridgeBot.ts';
import { createBuiltinBot } from './bots/builtinBots.ts';
import { WorkerJsBot } from './bots/workerBot.ts';
import { ArenaModal, type ArenaClearedMap } from './components/ArenaModal.tsx';
import { GameBoard } from './components/GameBoard.tsx';
import {
  BankChart,
  Emblem,
  EventFeed,
  Legend,
  RoverIcon,
  Timeline,
  type ScoreboardStatusTag,
} from './components/OfficialWidgets.tsx';
import { RulesModal } from './components/RulesModal.tsx';
import { SetupModal, type MatchConfig, type SeatSpec } from './components/SetupModal.tsx';
import { ARENA_SCENARIOS, buildArenaGame, type ArenaScenario, type ArenaScenarioId } from './arena/scenarios.ts';
import { upgradeCost } from './engine/config.ts';
import { createTurnInput, Game } from './engine/game.ts';
import {
  bfsPath,
  createMemory,
  resolveStandingOrder,
  updateMemoryFromGame,
  type BoardNavView,
  type PlayerMemory,
  type StandingOrder,
} from './engine/orders.ts';
import {
  CLS_NAMES,
  Cls,
  DIRC,
  DX,
  DY,
  Up,
  type Action,
  type ReplayData,
  type ReplayTurn,
  type Rover,
  type TurnInput,
} from './engine/types.ts';
import {
  fetchRoomState,
  rematchRemoteRoom,
  submitRemoteTurn,
  subscribeRoomEvents,
  type RoomAuthResponse,
  type RoomSnapshot,
} from './multiplayer/roomClient.ts';
import { CLASS_SHORT, PLAYER_COLORS, ReplayIndex, UP_NAMES, type TacticalOverlay } from './replay/officialDraw.ts';
import { sfx } from './utils/sound.ts';

interface LogLine {
  id: number;
  text: string;
  kind: 'info' | 'warn' | 'combat' | 'econ' | 'hazard';
}

interface StoredRemoteSession {
  code: string;
  token: string;
  seat: number | null;
}

const DEFAULT_MATCH: MatchConfig = {
  mode: 'hvai',
  p0: { kind: 'human', label: 'You (P0)' },
  p1: { kind: 'builtin', botId: 'starter', label: 'Starter Bot' },
  width: 36,
  height: 24,
  seed: 11,
  maxTurns: 300,
  mapLabel: 'M01 (36×24)',
  hotseatPrivacy: true,
  enforceTurnTimer: false,
};

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

function instantiateBot(spec: SeatSpec): BotDriver | null {
  if (spec.kind === 'human') return null;
  if (spec.kind === 'builtin') return createBuiltinBot(spec.botId);
  if (spec.kind === 'js') return new WorkerJsBot(spec.label, spec.code);
  return new BridgeBot(spec.nativeBotId, spec.label);
}

function buildRemoteBoardView(snap: RoomSnapshot): { board: BoardNavView; mem: PlayerMemory | null } {
  const r = snap.replay;
  const W = r.width;
  const H = r.height;
  const size = W * H;
  const rock = new Uint8Array(size);
  for (let i = 0; i < size; i++) rock[i] = r.rock[i] === '1' ? 1 : 0;
  const oil = new Uint8Array(size);
  for (const idx of r.oil) oil[idx] = 1;
  const latest = r.turns[r.turns.length - 1];
  const cfg = r.config;

  const idx = (x: number, y: number) => y * W + x;
  const cargoCap = (p: number, c: Cls) => {
    const mult =
      c === Cls.MINER
        ? cfg.miner_cargo
        : c === Cls.CARRIER
        ? cfg.carrier_cargo
        : c === Cls.SCOUT
        ? cfg.scout_cargo
        : 100;
    return Math.floor(((cfg.base_cargo + cfg.up_cargo * latest.levels[p][Up.CARGO]) * mult) / 100);
  };

  if (!snap.memory) {
    const ix = new ReplayIndex(r);
    const oreArr = ix.oreAt(r.turns.length - 1);
    return {
      board: {
        W,
        H,
        rock,
        oil,
        ore: oreArr,
        sites: r.vaults,
        cfg: { deposit_range: cfg.deposit_range ?? 1 },
        idx,
        cargoCap,
      },
      mem: null,
    };
  }

  const m = snap.memory;
  const portalSet = new Set<number>();
  for (const [a, b] of r.portals) {
    portalSet.add(a);
    portalSet.add(b);
  }
  const hazSet = new Set(r.hazards);
  const tileType = new Array<string>(size).fill('?');
  for (let i = 0; i < size; i++) {
    if (!m.explored[i]) continue;
    tileType[i] = rock[i] ? '#' : portalSet.has(i) ? 'P' : hazSet.has(i) ? 'H' : oil[i] ? '~' : '.';
  }
  const mem: PlayerMemory = {
    seenEver: Uint8Array.from(m.explored),
    tileType,
    lastOre: Int32Array.from(m.ore),
    lastCoins: Int32Array.from(m.coins),
  };
  return {
    board: {
      W,
      H,
      rock,
      oil,
      ore: mem.lastOre,
      sites: r.vaults,
      cfg: { deposit_range: cfg.deposit_range ?? 1 },
      idx,
      cargoCap,
    },
    mem,
  };
}

export default function App() {
  const [matchCfg, setMatchCfg] = useState<MatchConfig>(DEFAULT_MATCH);
  const lastFullMatchRef = useRef<MatchConfig>(DEFAULT_MATCH);
  const [game, setGame] = useState<Game>(() => {
    const g = new Game({ width: 36, height: 24, max_turns: 300 }, 2, 11);
    g.pl[0].name = DEFAULT_MATCH.p0.label;
    g.pl[1].name = DEFAULT_MATCH.p1.label;
    return g;
  });

  // Remote Multiplayer state (server-authoritative FoW)
  const [remoteSession, setRemoteSession] = useState<{
    code: string;
    token: string;
    seat: number | null;
    connected: boolean;
    snap: RoomSnapshot;
  } | null>(null);
  const [remoteCountdownSec, setRemoteCountdownSec] = useState<number | null>(null);

  // Replay inspection state (uploaded external replay)
  const [uploadedReplay, setUploadedReplay] = useState<ReplayData | null>(null);
  const [replayTurnIdx, setReplayTurnIdx] = useState(0);
  const [replayPlaying, setReplayPlaying] = useState(false);

  // Live scrubbing within current game (or live remote game)
  const [scrubTurn, setScrubTurn] = useState<number | null>(null);

  // Perspective & Board Visibility Options
  const [fogMode, setFogMode] = useState<number | null>(0);
  const [showHazards, setShowHazards] = useState(false);
  const [bannerClosed, setBannerClosed] = useState(false);

  // Play speed & Direct RPG/RTS mode vs Batch multi-rover turn planning
  const [directPlay, setDirectPlay] = useState(true);
  const [marchingLabel, setMarchingLabel] = useState<string | null>(null);
  const marchAbortRef = useRef<{ cancelled: boolean }>({ cancelled: false });

  // Human interaction state
  const [activePlayer, setActivePlayer] = useState(0);
  const [memories, setMemories] = useState<[PlayerMemory, PlayerMemory]>(() => {
    const m0 = createMemory(game.W, game.H);
    const m1 = createMemory(game.W, game.H);
    updateMemoryFromGame(m0, game, 0);
    if (game.P >= 2) updateMemoryFromGame(m1, game, 1);
    return [m0, m1];
  });
  const [selectedRoverId, setSelectedRoverId] = useState<number | null>(null);
  const [actionMode, setActionMode] = useState<'auto' | 'attack' | 'transfer'>('auto');
  const [pathMode, setPathMode] = useState<'bfs' | 'custom'>('bfs');
  const [customDraft, setCustomDraft] = useState<{ roverId: number; cells: number[] } | null>(null);
  const [sideTab, setSideTab] = useState<'events' | 'fleet' | 'legend' | 'console'>('events');
  const [humanInputs, setHumanInputs] = useState<[TurnInput, TurnInput]>([createTurnInput(), createTurnInput()]);
  const [standingOrders, setStandingOrders] = useState<[Map<number, StandingOrder>, Map<number, StandingOrder>]>(() => [
    new Map(),
    new Map(),
  ]);
  const [hoverCell, setHoverCell] = useState<[number, number] | null>(null);
  const [curtainFor, setCurtainFor] = useState<number | null>(null);

  // Bot & Simulation state
  const botsRef = useRef<[BotDriver | null, BotDriver | null]>([null, null]);
  const botInitDoneRef = useRef<[boolean, boolean]>([false, false]);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [autoPlay, setAutoPlay] = useState(false);
  const [aiSpeedMs, setAiSpeedMs] = useState(140);
  const [animNonce, setAnimNonce] = useState(0);
  const [logs, setLogs] = useState<LogLine[]>([]);
  const logIdRef = useRef(1);

  // Modals & Training Arena state
  const [initialRoomCode, setInitialRoomCode] = useState('');
  const [showSetup, setShowSetup] = useState(false);
  const [showArenaModal, setShowArenaModal] = useState(false);
  const [activeArena, setActiveArena] = useState<ArenaScenario | null>(null);
  const [clearedArenas, setClearedArenas] = useState<ArenaClearedMap>(() => {
    try {
      return JSON.parse(localStorage.getItem('cc_arena_cleared') || '{}');
    } catch {
      return {};
    }
  });
  const [showRules, setShowRules] = useState(false);
  const [soundOn, setSoundOn] = useState(true);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [shopOpen, setShopOpen] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);

  useEffect(() => {
    const onFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  const toggleFullscreen = useCallback(async () => {
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
        setIsFullscreen(false);
      } else {
        await document.documentElement.requestFullscreen();
        setIsFullscreen(true);
      }
    } catch {
      setIsFullscreen(f => !f);
    }
  }, []);

  const pushToast = useCallback((msg: string) => {
    setToastMsg(msg);
    setTimeout(() => setToastMsg(prev => (prev === msg ? null : prev)), 3600);
  }, []);

  const addLog = useCallback((text: string, kind: LogLine['kind'] = 'info') => {
    setLogs(prev => [{ id: logIdRef.current++, text, kind }, ...prev].slice(0, 120));
  }, []);

  const cancelMarch = useCallback(() => {
    marchAbortRef.current.cancelled = true;
    setMarchingLabel(null);
  }, []);

  const disposeBots = useCallback(() => {
    botsRef.current[0]?.dispose();
    botsRef.current[1]?.dispose();
    botsRef.current = [null, null];
    botInitDoneRef.current = [false, false];
  }, []);

  // Cleanup march/bots on unmount
  useEffect(() => {
    return () => {
      cancelMarch();
      disposeBots();
    };
  }, [cancelMarch, disposeBots]);

  // Reconnect or open Join dialog if ?room=CODE is present on initial load
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const urlRoom = params.get('room')?.trim().toUpperCase() || '';
    if (!urlRoom) return;
    try {
      const savedRaw = sessionStorage.getItem(`cc_room_${urlRoom}`);
      if (savedRaw) {
        const saved = JSON.parse(savedRaw) as StoredRemoteSession;
        fetchRoomState(saved.code, saved.token)
          .then(snap => {
            setRemoteSession({ code: saved.code, token: saved.token, seat: snap.seat, connected: true, snap });
            setMatchCfg(prev => ({
              ...prev,
              mode: 'remote',
              width: snap.replay.width,
              height: snap.replay.height,
              seed: snap.replay.seed,
              maxTurns: snap.maxTurns,
              mapLabel: `${snap.replay.width}×${snap.replay.height} · s${snap.replay.seed}`,
            }));
            if (snap.seat !== null) {
              setActivePlayer(snap.seat);
              setFogMode(snap.fullView ? null : snap.seat);
            } else {
              setFogMode(null);
            }
          })
          .catch(() => {
            setInitialRoomCode(urlRoom);
            setShowSetup(true);
          });
        return;
      }
    } catch {}
    setInitialRoomCode(urlRoom);
    setShowSetup(true);
  }, []);

  // Subscribe to SSE updates whenever a remote room session is active
  useEffect(() => {
    if (!remoteSession) return;
    const { code, token } = remoteSession;
    const unsub = subscribeRoomEvents(
      code,
      token,
      (snap, reason) => {
        setRemoteSession(prev => (prev && prev.code === code ? { ...prev, connected: true, snap } : prev));
        if (reason === 'turn_resolved') {
          setHumanInputs([createTurnInput(), createTurnInput()]);
          setActionMode('auto');
          setScrubTurn(null);
          setAnimNonce(n => n + 1);
          const lastEv = snap.replay.turns[snap.replay.turns.length - 1]?.events ?? [];
          if (lastEv.some(e => e[0] === 'die' || e[0] === 'elim')) sfx.explosion();
          else if (lastEv.some(e => e[0] === 'atk' || e[0] === 'turret')) sfx.attack();
          else if (lastEv.some(e => e[0] === 'dep')) sfx.deposit();
        } else if (reason === 'rematch') {
          cancelMarch();
          setHumanInputs([createTurnInput(), createTurnInput()]);
          setStandingOrders([new Map(), new Map()]);
          setBannerClosed(false);
          setScrubTurn(null);
          pushToast('Rematch started!');
        }
      },
      connected => {
        setRemoteSession(prev => (prev && prev.code === code ? { ...prev, connected } : prev));
      }
    );
    return unsub;
  }, [remoteSession?.code, remoteSession?.token, cancelMarch, pushToast]);

  // Remote countdown timer tick
  useEffect(() => {
    const deadline = remoteSession?.snap.turnDeadlineMs;
    if (!deadline || remoteSession?.snap.status !== 'playing') {
      setRemoteCountdownSec(null);
      return;
    }
    const tick = () => setRemoteCountdownSec(Math.max(0, Math.ceil((deadline - Date.now()) / 1000)));
    tick();
    const id = setInterval(tick, 500);
    return () => clearInterval(id);
  }, [remoteSession?.snap.turnDeadlineMs, remoteSession?.snap.status]);

  // Instantiate local bots whenever local match restarts
  useEffect(() => {
    if (matchCfg.mode === 'remote' || matchCfg.mode === 'solo') {
      disposeBots();
      return;
    }
    disposeBots();
    botsRef.current = [instantiateBot(matchCfg.p0), instantiateBot(matchCfg.p1)];
    return () => disposeBots();
  }, [matchCfg, disposeBots]);

  const isRemote = matchCfg.mode === 'remote' && remoteSession !== null;
  const canUseDirectPlay = (matchCfg.mode === 'hvai' || matchCfg.mode === 'solo') && !uploadedReplay;
  const instantEnabled = canUseDirectPlay && directPlay;

  const activeReplay: ReplayData = useMemo(() => {
    if (uploadedReplay) return uploadedReplay;
    if (isRemote && remoteSession) return remoteSession.snap.replay;
    return game.replayData();
  }, [uploadedReplay, isRemote, remoteSession, game, animNonce]);

  const latestTurn = activeReplay.turns.length - 1;
  const displayTurn = uploadedReplay
    ? Math.max(0, Math.min(latestTurn, replayTurnIdx))
    : scrubTurn !== null
    ? Math.max(0, Math.min(latestTurn, scrubTurn))
    : latestTurn;

  const isInspectingPast = uploadedReplay !== null || (scrubTurn !== null && scrubTurn < latestTurn);
  const controllingSeat = isRemote ? remoteSession?.snap.seat ?? null : matchCfg.mode === 'aivai' ? null : activePlayer;

  const currentSeatAlive = useMemo(() => {
    if (controllingSeat === null) return false;
    return Boolean(activeReplay.turns[latestTurn]?.alive[controllingSeat]);
  }, [controllingSeat, activeReplay, latestTurn]);

  const controlledRovers: Rover[] = useMemo(() => {
    if (controllingSeat === null || isInspectingPast) return [];
    const cur = activeReplay.turns[latestTurn];
    if (!cur) return [];
    return cur.rovers
      .filter(rv => rv[1] === controllingSeat)
      .map(rv => ({
        id: rv[0],
        owner: rv[1],
        x: rv[2],
        y: rv[3],
        hp: rv[4],
        cargo: rv[5],
        cls: rv[6] as Cls,
        stuck: rv[7],
      }));
  }, [controllingSeat, isInspectingPast, activeReplay, latestTurn]);

  const visibleEnemies: Rover[] = useMemo(() => {
    if (controllingSeat === null || isInspectingPast) return [];
    const cur = activeReplay.turns[latestTurn];
    if (!cur) return [];
    const vis = !isRemote && !uploadedReplay ? game.visible(controllingSeat) : null;
    return cur.rovers
      .filter(rv => rv[1] !== controllingSeat && (!vis || vis[rv[3] * game.W + rv[2]] === 1))
      .map(rv => ({
        id: rv[0],
        owner: rv[1],
        x: rv[2],
        y: rv[3],
        hp: rv[4],
        cargo: rv[5],
        cls: rv[6] as Cls,
        stuck: rv[7],
      }));
  }, [controllingSeat, isInspectingPast, activeReplay, latestTurn, isRemote, uploadedReplay, game]);

  useEffect(() => {
    if (selectedRoverId && controlledRovers.some(r => r.id === selectedRoverId)) return;
    setSelectedRoverId(controlledRovers[0]?.id ?? null);
  }, [controlledRovers, selectedRoverId]);

  const ensureBotInitialized = useCallback(
    async (pIdx: number, g: Game) => {
      const bot = botsRef.current[pIdx];
      if (!bot) return;
      if (botInitDoneRef.current[pIdx]) return;
      const initTimeout = matchCfg.enforceTurnTimer ? g.cfg.init_ms : 15000;
      addLog(`Initializing ${bot.name} (P${pIdx})...`);
      const t0 = performance.now();
      const res = await bot.init(g.initText(pIdx), pIdx, initTimeout);
      const ms = Math.round(performance.now() - t0);
      botInitDoneRef.current[pIdx] = true;
      for (const s of res.stderr ?? []) addLog(`[P${pIdx} stderr] ${s}`, 'warn');
      if (!res.ok) {
        g.eliminate(pIdx, res.error || 'failed init');
        addLog(`P${pIdx} eliminated during init: ${res.error || 'unknown error'}`, 'combat');
      } else {
        addLog(`${bot.name} READY (${ms}ms)`);
      }
    },
    [matchCfg.enforceTurnTimer, addLog]
  );

  const applyStandingOrdersForSeat = useCallback(
    (g: Game, p: number, baseInput: TurnInput, ordersMap: Map<number, StandingOrder>, mem: PlayerMemory): TurnInput => {
      const nextInput: TurnInput = {
        upgrade: baseInput.upgrade,
        spawn: baseInput.spawn,
        acts: new Map(baseInput.acts),
      };
      const blocked = new Set<number>();
      for (const rv of g.rovers) {
        if (rv.owner === p) blocked.add(rv.y * g.W + rv.x);
      }
      for (const rv of g.rovers) {
        if (rv.owner !== p || nextInput.acts.has(rv.id)) continue;
        const ord = ordersMap.get(rv.id);
        if (!ord) continue;
        const res = resolveStandingOrder(g, mem, rv, ord, blocked);
        if (res.done) {
          ordersMap.delete(rv.id);
        } else {
          if (res.updatedOrder) ordersMap.set(rv.id, res.updatedOrder);
          if (res.action) {
            nextInput.acts.set(rv.id, res.action);
            if (res.action.kind === 'M' && res.action.dir !== undefined) {
              const nx = rv.x + DX[res.action.dir];
              const ny = rv.y + DY[res.action.dir];
              if (g.inb(nx, ny)) blocked.add(ny * g.W + nx);
            }
          }
        }
      }
      return nextInput;
    },
    []
  );

  // Core 1-turn local resolver (usable from manual End Turn AND Direct 1-click/multi-step moves)
  const commitLocalTurn = useCallback(
    async (explicitInputs?: TurnInput[], ordersOverride?: [Map<number, StandingOrder>, Map<number, StandingOrder>]): Promise<ReplayTurn | null> => {
      if (busyRef.current || game.gameOver() || isRemote || uploadedReplay) return null;
      busyRef.current = true;
      setBusy(true);
      try {
        const curOrders: [Map<number, StandingOrder>, Map<number, StandingOrder>] = ordersOverride ?? [
          new Map(standingOrders[0]),
          new Map(standingOrders[1]),
        ];

        const prepared: TurnInput[] = [];
        for (let pIdx = 0; pIdx < game.P; pIdx++) {
          const explicit = explicitInputs?.[pIdx];
          if (pIdx === 1 && activeArena?.scriptedEnemyTurn && !botsRef.current[1]) {
            prepared.push(explicit ?? activeArena.scriptedEnemyTurn(game));
          } else if (botsRef.current[pIdx]) {
            prepared.push(explicit ?? createTurnInput());
          } else {
            const base = explicit ?? humanInputs[pIdx] ?? createTurnInput();
            prepared.push(applyStandingOrdersForSeat(game, pIdx, base, curOrders[pIdx], memories[pIdx]));
          }
        }

        for (let pIdx = 0; pIdx < game.P; pIdx++) {
          const bot = botsRef.current[pIdx];
          if (bot && !game.pl[pIdx].eliminated) {
            await ensureBotInitialized(pIdx, game);
          }
        }

        if (game.gameOver()) {
          const rt = game.recordTurn();
          setAnimNonce(n => n + 1);
          setAutoPlay(false);
          disposeBots();
          sfx.victory();
          return rt;
        }

        game.turn++;
        const maxStrikes = game.cfg.max_strikes ?? 3;
        for (let pIdx = 0; pIdx < game.P; pIdx++) {
          const bot = botsRef.current[pIdx];
          if (!bot || game.pl[pIdx].eliminated) continue;
          const timeoutMs = matchCfg.enforceTurnTimer ? game.cfg.turn_ms : 6000;
          const res = await bot.decide(game.frame(pIdx), game.turn, timeoutMs);
          for (const s of res.stderr ?? []) addLog(`[P${pIdx}] ${s}`, 'warn');
          if (res.eliminatedReason) {
            game.eliminate(pIdx, res.eliminatedReason);
            addLog(`P${pIdx} eliminated: ${res.eliminatedReason}`, 'combat');
          } else if (res.timedOut) {
            game.pl[pIdx].timeouts++;
            if (game.pl[pIdx].timeouts > maxStrikes) {
              game.eliminate(pIdx, `exceeded ${maxStrikes} timeouts (${game.pl[pIdx].timeouts}th timeout)`);
              addLog(`P${pIdx} eliminated: exceeded ${maxStrikes} timeouts (4th timeout)`, 'combat');
            } else {
              addLog(
                `P${pIdx} timeout #${game.pl[pIdx].timeouts}/${maxStrikes} tolerated (>${maxStrikes} eliminates)`,
                'warn'
              );
            }
            prepared[pIdx] = createTurnInput();
          } else {
            const semi = res.commandLine.indexOf(';');
            const body = semi >= 0 ? res.commandLine.slice(semi + 1) : res.commandLine;
            prepared[pIdx] = game.parseCommands(pIdx, body);
          }
        }

        game.step(prepared);
        const rt = game.recordTurn();
        updateMemoryFromGame(memories[0], game, 0);
        if (game.P >= 2) updateMemoryFromGame(memories[1], game, 1);
        setMemories([memories[0], memories[1]]);
        setStandingOrders(curOrders);
        setHumanInputs([createTurnInput(), createTurnInput()]);
        setActionMode('auto');
        setScrubTurn(null);
        setAnimNonce(n => n + 1);

        if (activeArena) {
          const ev = activeArena.evaluate(game);
          if (ev.won) {
            game.pl[0].eliminated = false;
            setClearedArenas(prev => {
              const prevRec = prev[activeArena.id];
              const next: ArenaClearedMap = {
                ...prev,
                [activeArena.id]: { bestTurns: prevRec ? Math.min(prevRec.bestTurns, game.turn) : game.turn },
              };
              try {
                localStorage.setItem('cc_arena_cleared', JSON.stringify(next));
              } catch {}
              return next;
            });
            sfx.victory();
            pushToast(`Arena Cleared in ${game.turn} turns: ${activeArena.title}!`);
          } else if (ev.lost) {
            sfx.explosion();
            pushToast(`Mission Failed: ${ev.outcomeReason || 'Try another tactic!'}`);
          } else if (rt.events.some(e => e[0] === 'die' || e[0] === 'elim')) sfx.explosion();
          else if (rt.events.some(e => e[0] === 'atk' || e[0] === 'turret')) sfx.attack();
          else if (rt.events.some(e => e[0] === 'dep')) sfx.deposit();
          else if (rt.events.some(e => e[0] === 'warp')) sfx.warp();
          else sfx.turnResolve();
          return rt;
        }

        if (rt.events.some(e => e[0] === 'die' || e[0] === 'elim')) sfx.explosion();
        else if (rt.events.some(e => e[0] === 'atk' || e[0] === 'turret')) sfx.attack();
        else if (rt.events.some(e => e[0] === 'dep')) sfx.deposit();
        else if (rt.events.some(e => e[0] === 'warp')) sfx.warp();
        else sfx.turnResolve();

        if (game.gameOver()) {
          setAutoPlay(false);
          disposeBots();
          sfx.victory();
        }
        return rt;
      } catch (err) {
        addLog(`Engine error: ${(err as Error).message}`, 'combat');
        return null;
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
    },
    [
      game,
      isRemote,
      uploadedReplay,
      standingOrders,
      humanInputs,
      memories,
      matchCfg,
      activeArena,
      applyStandingOrdersForSeat,
      ensureBotInitialized,
      disposeBots,
      addLog,
      pushToast,
    ]
  );

  // Instant single-turn helper merging a direct action/spawn/upgrade with any queued orders
  const executeDirectSingleTurn = useCallback(
    async (patch: { roverId?: number; action?: Action; spawn?: Cls; upgrade?: Up }): Promise<ReplayTurn | null> => {
      if (controllingSeat === null || game.gameOver() || !canUseDirectPlay) return null;
      const cur = humanInputs[controllingSeat] ?? createTurnInput();
      const seatInput: TurnInput = {
        spawn: patch.spawn !== undefined ? patch.spawn : cur.spawn,
        upgrade: patch.upgrade !== undefined ? patch.upgrade : cur.upgrade,
        acts: new Map(cur.acts),
      };
      if (patch.roverId !== undefined && patch.action) {
        seatInput.acts.set(patch.roverId, patch.action);
      }
      const arr: TurnInput[] = [];
      for (let p = 0; p < game.P; p++) {
        arr.push(p === controllingSeat ? seatInput : createTurnInput());
      }
      return await commitLocalTurn(arr);
    },
    [controllingSeat, game, canUseDirectPlay, humanInputs, commitLocalTurn]
  );

  // Multi-turn direct execution along an explicit cell-by-cell custom path OR BFS destination
  const runDirectCustomPath = useCallback(
    async (roverId: number, cells: number[]) => {
      if (controllingSeat === null || !canUseDirectPlay || game.gameOver() || busyRef.current) return;
      if (cells.length < 2) return;

      cancelMarch();
      const token = { cancelled: false };
      marchAbortRef.current = token;
      setMarchingLabel(`Following custom path (${cells.length - 1} steps)...`);

      const visBefore = game.visible(controllingSeat);
      const initialSeenEnemies = new Set<number>(
        game.rovers.filter(r => r.owner !== controllingSeat && visBefore[game.idx(r.x, r.y)] === 1).map(r => r.id)
      );

      let cursor = 1;
      let steps = 0;
      const maxSteps = Math.max(1, game.cfg.max_turns - game.turn);
      try {
        while (!token.cancelled && !game.gameOver() && cursor < cells.length && steps < maxSteps) {
          const me = game.rovers.find(r => r.id === roverId && r.owner === controllingSeat);
          if (!me) {
            pushToast(`Rover #${roverId} no longer active.`);
            break;
          }
          if (me.stuck) {
            pushToast(`Stopped at T${game.turn}: #${roverId} is stuck in oil.`);
            break;
          }
          while (cursor < cells.length && cells[cursor] === me.y * game.W + me.x) {
            cursor++;
          }
          if (cursor >= cells.length) break;

          const targetCell = cells[cursor];
          const tx = targetCell % game.W;
          const ty = Math.trunc(targetCell / game.W);
          let dir = -1;
          for (let d = 0; d < 4; d++) {
            if (me.x + DX[d] === tx && me.y + DY[d] === ty) dir = d;
          }

          if (dir < 0) {
            // Bridge between user's non-adjacent custom checkpoints
            const blocked = new Set<number>();
            for (const rv of game.rovers) if (rv.id !== me.id) blocked.add(rv.y * game.W + rv.x);
            const seg = bfsPath(game, memories[controllingSeat], me.x, me.y, (gx, gy) => gx === tx && gy === ty, blocked, true);
            const nextStep = seg.length > 0 ? seg[0] : bfsPath(game, memories[controllingSeat], me.x, me.y, (gx, gy) => gx === tx && gy === ty, blocked, false)[0];
            if (nextStep === undefined) {
              pushToast(`Stopped at T${game.turn}: custom checkpoint (${tx},${ty}) blocked.`);
              break;
            }
            const sx = nextStep % game.W;
            const sy = Math.trunc(nextStep / game.W);
            for (let d = 0; d < 4; d++) if (me.x + DX[d] === sx && me.y + DY[d] === sy) dir = d;
          }
          if (dir < 0) break;

          const prevHp = me.hp;
          const rt = await executeDirectSingleTurn({ roverId: me.id, action: { kind: 'M', dir } });
          steps++;
          if (!rt || token.cancelled || game.gameOver()) break;

          const meAfter = game.rovers.find(r => r.id === roverId && r.owner === controllingSeat);
          if (!meAfter) {
            pushToast(`Stopped at T${game.turn}: #${roverId} was destroyed!`);
            break;
          }
          if (meAfter.hp < prevHp) {
            pushToast(`Stopped at T${game.turn}: #${roverId} took damage (${prevHp - meAfter.hp} HP)!`);
            break;
          }
          if (meAfter.stuck) {
            pushToast(`Stopped at T${game.turn}: #${roverId} entered oil.`);
            break;
          }
          if (rt.events.some(e => e[0] === 'warp' && e[1] === meAfter.id)) {
            pushToast(`Stopped at T${game.turn}: #${roverId} warped via portal to (${meAfter.x}, ${meAfter.y})!`);
            break;
          }

          const visNow = game.visible(controllingSeat);
          const remainingSet = new Set(cells.slice(cursor));
          const intruder = game.rovers.find(rv => {
            if (rv.owner === controllingSeat || visNow[game.idx(rv.x, rv.y)] !== 1) return false;
            const manh = Math.abs(rv.x - meAfter.x) + Math.abs(rv.y - meAfter.y);
            return !initialSeenEnemies.has(rv.id) || manh <= 2 || remainingSet.has(rv.y * game.W + rv.x);
          });
          if (intruder) {
            pushToast(
              `Stopped at T${game.turn}: opponent ${CLASS_SHORT[intruder.cls]} #${intruder.id} at (${intruder.x},${intruder.y}) intercepted!`
            );
            break;
          }
          await sleep(55);
        }
      } finally {
        if (marchAbortRef.current === token) setMarchingLabel(null);
      }
    },
    [controllingSeat, canUseDirectPlay, game, cancelMarch, memories, executeDirectSingleTurn, pushToast]
  );

  // Multi-turn direct auto-march / hunt / mine-until-full with strict opponent & hazard interrupts
  const runDirectMoveTo = useCallback(
    async (roverId: number, tx: number, ty: number, huntEnemyId?: number) => {
      if (controllingSeat === null || !canUseDirectPlay || game.gameOver() || busyRef.current) return;
      if (tx < 0 || ty < 0 || tx >= game.W || ty >= game.H) return;
      if (game.rock[game.idx(tx, ty)]) return;

      cancelMarch();
      const token = { cancelled: false };
      marchAbortRef.current = token;
      setMarchingLabel(huntEnemyId !== undefined ? `Hunting #${huntEnemyId}...` : `Moving #${roverId} → (${tx},${ty})`);

      const visBefore = game.visible(controllingSeat);
      const initialSeenEnemies = new Set<number>(
        game.rovers.filter(r => r.owner !== controllingSeat && visBefore[game.idx(r.x, r.y)] === 1).map(r => r.id)
      );

      let steps = 0;
      const maxSteps = Math.max(1, game.cfg.max_turns - game.turn);
      try {
        while (!token.cancelled && !game.gameOver() && steps < maxSteps) {
          const me = game.rovers.find(r => r.id === roverId && r.owner === controllingSeat);
          if (!me) {
            pushToast(`Rover #${roverId} no longer active.`);
            break;
          }
          if (me.stuck) {
            pushToast(`Stopped at T${game.turn}: #${roverId} is stuck in oil (1 turn to clear).`);
            break;
          }

          let goalX = tx;
          let goalY = ty;
          if (huntEnemyId !== undefined) {
            const tgt = game.rovers.find(r => r.id === huntEnemyId);
            const visNow = game.visible(controllingSeat);
            if (!tgt || visNow[game.idx(tgt.x, tgt.y)] !== 1) {
              pushToast(`Stopped at T${game.turn}: target #${huntEnemyId} left sight.`);
              break;
            }
            goalX = tgt.x;
            goalY = tgt.y;
            if (Math.abs(me.x - goalX) + Math.abs(me.y - goalY) === 1) {
              // In melee range! Stop so user can hit Attack or attack if direct click
              pushToast(`Reached #${huntEnemyId} at T${game.turn} — ready to Attack!`);
              break;
            }
          } else if (me.x === goalX && me.y === goalY) {
            break;
          }

          // Clear previous queued standing order for this rover while marching directly
          const blocked = new Set<number>();
          for (const rv of game.rovers) {
            if (rv.id !== me.id) blocked.add(rv.y * game.W + rv.x);
          }

          let path = bfsPath(
            game,
            memories[controllingSeat],
            me.x,
            me.y,
            (gx, gy) =>
              huntEnemyId !== undefined ? Math.abs(gx - goalX) + Math.abs(gy - goalY) === 1 : gx === goalX && gy === goalY,
            blocked,
            true
          );
          if (path.length === 0) {
            path = bfsPath(
              game,
              memories[controllingSeat],
              me.x,
              me.y,
              (gx, gy) =>
                huntEnemyId !== undefined ? Math.abs(gx - goalX) + Math.abs(gy - goalY) === 1 : gx === goalX && gy === goalY,
              blocked,
              false
            );
          }
          if (path.length === 0) {
            // Try ignoring enemy tiles if path was blocked solely by another rover to check interruption
            pushToast(`Stopped at T${game.turn}: route to (${goalX}, ${goalY}) blocked.`);
            break;
          }

          const nextCell = path[0];
          const nx = nextCell % game.W;
          const ny = Math.trunc(nextCell / game.W);
          let dir = -1;
          for (let d = 0; d < 4; d++) {
            if (me.x + DX[d] === nx && me.y + DY[d] === ny) dir = d;
          }
          if (dir < 0) break;

          const prevHp = me.hp;
          const rt = await executeDirectSingleTurn({ roverId: me.id, action: { kind: 'M', dir } });
          steps++;
          if (!rt || token.cancelled || game.gameOver()) break;

          const meAfter = game.rovers.find(r => r.id === roverId && r.owner === controllingSeat);
          if (!meAfter) {
            pushToast(`Stopped at T${game.turn}: #${roverId} was destroyed!`);
            break;
          }
          if (meAfter.hp < prevHp) {
            pushToast(`Stopped at T${game.turn}: #${roverId} took damage (${prevHp - meAfter.hp} HP)!`);
            break;
          }
          if (meAfter.stuck) {
            pushToast(`Stopped at T${game.turn}: #${roverId} entered oil.`);
            break;
          }
          if (rt.events.some(e => e[0] === 'warp' && e[1] === meAfter.id)) {
            pushToast(`Stopped at T${game.turn}: #${roverId} warped via portal to (${meAfter.x}, ${meAfter.y})!`);
            break;
          }

          // Check opponent interruption (newly spotted enemy OR enemy adjacent/intercepting path)
          const visNow = game.visible(controllingSeat);
          let intruder: Rover | null = null;
          for (const rv of game.rovers) {
            if (rv.owner === controllingSeat) continue;
            if (visNow[game.idx(rv.x, rv.y)] !== 1) continue;
            if (huntEnemyId !== undefined && rv.id === huntEnemyId) continue;
            const manh = Math.abs(rv.x - meAfter.x) + Math.abs(rv.y - meAfter.y);
            const pathCellsSet = new Set(path);
            if (!initialSeenEnemies.has(rv.id) || manh <= 2 || pathCellsSet.has(rv.y * game.W + rv.x)) {
              intruder = rv;
              break;
            }
          }
          if (intruder) {
            pushToast(
              `Stopped at T${game.turn}: opponent ${CLASS_SHORT[intruder.cls]} #${intruder.id} at (${intruder.x},${intruder.y}) intercepted!`
            );
            break;
          }

          if (huntEnemyId !== undefined) {
            const tgtAfter = game.rovers.find(r => r.id === huntEnemyId);
            if (tgtAfter && Math.abs(meAfter.x - tgtAfter.x) + Math.abs(meAfter.y - tgtAfter.y) === 1) {
              pushToast(`Reached opponent #${huntEnemyId} at T${game.turn} — click Attack to strike!`);
              break;
            }
          } else if (meAfter.x === tx && meAfter.y === ty) {
            break;
          }

          await sleep(55);
        }
      } finally {
        if (marchAbortRef.current === token) setMarchingLabel(null);
      }
    },
    [controllingSeat, canUseDirectPlay, game, cancelMarch, memories, executeDirectSingleTurn, pushToast]
  );

  // Mine until full cargo or ore depleted or opponent interrupt
  const runDirectMineUntilFull = useCallback(
    async (roverId: number) => {
      if (controllingSeat === null || !canUseDirectPlay || game.gameOver() || busyRef.current) return;
      const startMe = game.rovers.find(r => r.id === roverId && r.owner === controllingSeat);
      if (!startMe || startMe.cls === Cls.CARRIER) return;

      cancelMarch();
      const token = { cancelled: false };
      marchAbortRef.current = token;
      setMarchingLabel(`Mining #${roverId} until full...`);

      const visBefore = game.visible(controllingSeat);
      const initialEnemies = new Set<number>(
        game.rovers.filter(r => r.owner !== controllingSeat && visBefore[game.idx(r.x, r.y)] === 1).map(r => r.id)
      );

      let turns = 0;
      const maxTurns = Math.max(1, game.cfg.max_turns - game.turn);
      try {
        while (!token.cancelled && !game.gameOver() && turns < maxTurns) {
          const me = game.rovers.find(r => r.id === roverId && r.owner === controllingSeat);
          if (!me) break;
          const cap = game.cargoCap(controllingSeat, me.cls);
          const oreHere = game.ore[game.idx(me.x, me.y)];
          if (me.cargo >= cap || oreHere <= 0) break;

          const prevHp = me.hp;
          const rt = await executeDirectSingleTurn({ roverId: me.id, action: { kind: 'X' } });
          turns++;
          if (!rt || token.cancelled || game.gameOver()) break;

          const meAfter = game.rovers.find(r => r.id === roverId && r.owner === controllingSeat);
          if (!meAfter || meAfter.hp < prevHp) {
            pushToast(`Stopped mining at T${game.turn}: rover took damage!`);
            break;
          }
          const visNow = game.visible(controllingSeat);
          const threat = game.rovers.find(
            rv =>
              rv.owner !== controllingSeat &&
              visNow[game.idx(rv.x, rv.y)] === 1 &&
              (!initialEnemies.has(rv.id) || Math.abs(rv.x - meAfter.x) + Math.abs(rv.y - meAfter.y) <= 2)
          );
          if (threat) {
            pushToast(`Stopped mining at T${game.turn}: opponent #${threat.id} approached!`);
            break;
          }
          if (meAfter.cargo >= game.cargoCap(controllingSeat, meAfter.cls) || game.ore[game.idx(meAfter.x, meAfter.y)] <= 0) {
            break;
          }
          await sleep(45);
        }
      } finally {
        if (marchAbortRef.current === token) setMarchingLabel(null);
      }
    },
    [controllingSeat, canUseDirectPlay, game, cancelMarch, executeDirectSingleTurn, pushToast]
  );

  // Remote turn submit
  const handleRemoteSubmit = useCallback(
    async (lock: boolean, overrideInput?: TurnInput) => {
      if (!remoteSession) return;
      const snap = remoteSession.snap;
      if (snap.seat === null || snap.status !== 'playing') return;
      const seat = snap.seat;
      const baseInput = overrideInput ?? humanInputs[seat] ?? createTurnInput();
      const actsObj: Record<string, Action> = {};

      const { board, mem } = buildRemoteBoardView(snap);
      const blocked = new Set<number>();
      for (const rv of controlledRovers) blocked.add(rv.y * board.W + rv.x);

      const nextOrders = new Map(standingOrders[seat]);
      for (const rv of controlledRovers) {
        const manual = baseInput.acts.get(rv.id);
        if (manual) {
          actsObj[String(rv.id)] = manual;
          continue;
        }
        const ord = nextOrders.get(rv.id);
        if (ord) {
          const res = resolveStandingOrder(board, mem, rv, ord, blocked);
          if (res.done) {
            nextOrders.delete(rv.id);
          } else {
            if (res.updatedOrder) nextOrders.set(rv.id, res.updatedOrder);
            if (res.action) {
              actsObj[String(rv.id)] = res.action;
              if (res.action.kind === 'M' && res.action.dir !== undefined) {
                const nx = rv.x + DX[res.action.dir];
                const ny = rv.y + DY[res.action.dir];
                if (nx >= 0 && ny >= 0 && nx < board.W && ny < board.H) blocked.add(ny * board.W + nx);
              }
            }
          }
        }
      }

      if (seat === 0) setStandingOrders([nextOrders, standingOrders[1]]);
      else setStandingOrders([standingOrders[0], nextOrders]);

      busyRef.current = true;
      setBusy(true);
      try {
        const res = await submitRemoteTurn(remoteSession.code, remoteSession.token, {
          turn: snap.turn,
          upgrade: baseInput.upgrade,
          spawn: baseInput.spawn,
          acts: actsObj,
          lock,
        });
        setRemoteSession(prev => (prev ? { ...prev, snap: res.snapshot } : prev));
        if (res.resolved) {
          setHumanInputs([createTurnInput(), createTurnInput()]);
          setAnimNonce(n => n + 1);
        }
      } catch (err) {
        pushToast((err as Error).message);
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
    },
    [remoteSession, humanInputs, controlledRovers, standingOrders, pushToast]
  );

  const handleEndTurnClick = useCallback(() => {
    if (marchingLabel) {
      cancelMarch();
      return;
    }
    if (isInspectingPast) {
      setScrubTurn(null);
      return;
    }
    if (isRemote && remoteSession) {
      handleRemoteSubmit(!remoteSession.snap.myLocked);
      return;
    }
    if (matchCfg.mode === 'hvh') {
      if (activePlayer === 0 && !game.pl[1].eliminated) {
        setActivePlayer(1);
        if (matchCfg.hotseatPrivacy) {
          setFogMode(1);
          setCurtainFor(1);
        }
      } else {
        setActivePlayer(0);
        if (matchCfg.hotseatPrivacy) {
          setFogMode(0);
          setCurtainFor(0);
        }
        commitLocalTurn();
      }
      return;
    }
    commitLocalTurn();
  }, [
    marchingLabel,
    cancelMarch,
    isInspectingPast,
    isRemote,
    remoteSession,
    handleRemoteSubmit,
    matchCfg,
    activePlayer,
    game,
    commitLocalTurn,
  ]);

  // Bot vs Bot Auto-play loop
  useEffect(() => {
    if (!autoPlay || isRemote || uploadedReplay || matchCfg.mode !== 'aivai' || game.gameOver()) return;
    const t = setTimeout(() => {
      if (!busyRef.current) commitLocalTurn();
    }, aiSpeedMs);
    return () => clearTimeout(t);
  }, [autoPlay, isRemote, uploadedReplay, matchCfg.mode, game, game.turn, aiSpeedMs, commitLocalTurn]);

  // External replay playback loop
  useEffect(() => {
    if (!uploadedReplay || !replayPlaying) return;
    if (replayTurnIdx >= uploadedReplay.turns.length - 1) {
      setReplayPlaying(false);
      return;
    }
    const id = setTimeout(() => setReplayTurnIdx(idx => Math.min(uploadedReplay.turns.length - 1, idx + 1)), 120);
    return () => clearTimeout(id);
  }, [uploadedReplay, replayPlaying, replayTurnIdx]);

  // Start local match (Solo, HvAI, HvH, AIvAI)
  const handleStartLocalMatch = (cfg: MatchConfig) => {
    cancelMarch();
    disposeBots();
    setActiveArena(null);
    setRemoteSession(null);
    setUploadedReplay(null);
    setReplayPlaying(false);
    setScrubTurn(null);
    setBannerClosed(false);
    setAutoPlay(cfg.mode === 'aivai');
    if (window.location.search.includes('room=')) {
      window.history.replaceState({}, '', window.location.pathname);
    }

    const numP = cfg.mode === 'solo' ? 1 : 2;
    const g = new Game({ width: cfg.width, height: cfg.height, max_turns: cfg.maxTurns }, numP, cfg.seed);
    g.pl[0].name = cfg.mode === 'solo' ? 'Solo Explorer' : cfg.p0.label;
    if (numP >= 2) g.pl[1].name = cfg.p1.label;

    const m0 = createMemory(g.W, g.H);
    const m1 = createMemory(g.W, g.H);
    updateMemoryFromGame(m0, g, 0);
    if (numP >= 2) updateMemoryFromGame(m1, g, 1);

    const initSeat = cfg.mode === 'hvai' && cfg.p0.kind !== 'human' && cfg.p1.kind === 'human' ? 1 : 0;

    setMatchCfg(cfg);
    setGame(g);
    setMemories([m0, m1]);
    setHumanInputs([createTurnInput(), createTurnInput()]);
    setStandingOrders([new Map(), new Map()]);
    setActivePlayer(initSeat);
    setFogMode(cfg.mode === 'aivai' ? null : initSeat);
    setLogs([]);
    lastFullMatchRef.current = cfg;
    setShowSetup(false);
    setShopOpen(false);
    if (cfg.mode === 'aivai') setDrawerOpen(true);
    setCurtainFor(null);
    addLog(
      cfg.mode === 'solo'
        ? `Solo practice started on ${cfg.mapLabel}`
        : `Match started: ${cfg.p0.label} vs ${cfg.p1.label} on ${cfg.mapLabel}`
    );
  };

  // Start interactive Training Arena mission
  const handleStartArena = useCallback(
    (scenarioId: ArenaScenarioId) => {
      cancelMarch();
      disposeBots();
      setRemoteSession(null);
      setUploadedReplay(null);
      setReplayPlaying(false);
      setScrubTurn(null);
      setBannerClosed(false);
      setAutoPlay(false);
      setShowSetup(false);
      setShowArenaModal(false);
      setShopOpen(false);

      const { game: g, scenario } = buildArenaGame(scenarioId);
      const m0 = createMemory(g.W, g.H);
      const m1 = createMemory(g.W, g.H);
      updateMemoryFromGame(m0, g, 0);
      if (g.P >= 2) updateMemoryFromGame(m1, g, 1);

      setActiveArena(scenario);
      setMatchCfg({
        mode: scenario.numPlayers === 1 ? 'solo' : 'hvai',
        p0: { kind: 'human', label: g.pl[0]?.name || 'You' },
        p1: scenario.builtinOpponent
          ? { kind: 'builtin', botId: scenario.builtinOpponent, label: g.pl[1]?.name || 'Boss' }
          : { kind: 'human', label: g.pl[1]?.name || 'Defender' },
        width: g.W,
        height: g.H,
        seed: g.seed,
        maxTurns: scenario.maxTurns,
        mapLabel: `Arena #${scenario.order}: ${scenario.title}`,
        hotseatPrivacy: false,
        enforceTurnTimer: false,
      });
      setGame(g);
      setMemories([m0, m1]);
      setHumanInputs([createTurnInput(), createTurnInput()]);
      setStandingOrders([new Map(), new Map()]);
      setCustomDraft(null);
      setActivePlayer(0);
      setDirectPlay(true);
      setFogMode(0);
      setLogs([
        { id: logIdRef.current++, text: `Mission #${scenario.order}: ${scenario.title}`, kind: 'econ' },
        { id: logIdRef.current++, text: scenario.lesson, kind: 'info' },
      ]);
      setCurtainFor(null);
    },
    [cancelMarch, disposeBots]
  );

  const handleExitArena = useCallback(() => {
    handleStartLocalMatch(lastFullMatchRef.current);
  }, [handleStartLocalMatch]);

  // Join / Create remote room
  const handleJoinRemote = (auth: RoomAuthResponse, meta: { mapLabel: string }) => {
    cancelMarch();
    setActiveArena(null);
    disposeBots();
    setUploadedReplay(null);
    setReplayPlaying(false);
    setAutoPlay(false);
    setScrubTurn(null);
    setBannerClosed(false);
    setShowSetup(false);

    try {
      sessionStorage.setItem(
        `cc_room_${auth.code}`,
        JSON.stringify({ code: auth.code, token: auth.token, seat: auth.seat } satisfies StoredRemoteSession)
      );
      window.history.replaceState({}, '', `?room=${encodeURIComponent(auth.code)}`);
    } catch {}

    const r = auth.snapshot.replay;
    setMatchCfg({
      mode: 'remote',
      p0: { kind: 'human', label: auth.snapshot.players[0]?.name || 'P0' },
      p1: { kind: 'human', label: auth.snapshot.players[1]?.name || 'P1' },
      width: r.width,
      height: r.height,
      seed: r.seed,
      maxTurns: auth.snapshot.maxTurns,
      mapLabel: meta.mapLabel,
      hotseatPrivacy: false,
      enforceTurnTimer: false,
    });
    setRemoteSession({
      code: auth.code,
      token: auth.token,
      seat: auth.seat,
      connected: true,
      snap: auth.snapshot,
    });
    setHumanInputs([createTurnInput(), createTurnInput()]);
    setStandingOrders([new Map(), new Map()]);
    if (auth.seat !== null) {
      setActivePlayer(auth.seat);
      setFogMode(auth.snapshot.fullView ? null : auth.seat);
    } else {
      setFogMode(null);
    }
    pushToast(`Connected to room ${auth.code} (${auth.seat === null ? 'Spectator' : `Player ${auth.seat + 1}`})`);
  };

  const handleLoadReplay = (rep: ReplayData) => {
    cancelMarch();
    setActiveArena(null);
    disposeBots();
    setRemoteSession(null);
    setAutoPlay(false);
    setUploadedReplay(rep);
    setReplayTurnIdx(0);
    setReplayPlaying(false);
    setBannerClosed(false);
    setFogMode(null);
    setShowSetup(false);
    setShopOpen(false);
    setDrawerOpen(true);
    addLog(`Loaded replay: ${rep.players.join(' vs ')} (${rep.turns.length - 1} turns)`);
  };

  const handleTakeOverHere = () => {
    cancelMarch();
    const srcReplay = uploadedReplay ?? activeReplay;
    const t = displayTurn;
    const restored = Game.fromReplay(srcReplay, t);
    const m0 = createMemory(restored.W, restored.H);
    const m1 = createMemory(restored.W, restored.H);
    updateMemoryFromGame(m0, restored, 0);
    if (restored.P >= 2) updateMemoryFromGame(m1, restored, 1);
    setUploadedReplay(null);
    setReplayPlaying(false);
    setScrubTurn(null);
    setAutoPlay(false);
    setGame(restored);
    setMemories([m0, m1]);
    setMatchCfg({
      mode: restored.P === 1 ? 'solo' : 'hvh',
      p0: { kind: 'human', label: restored.pl[0]?.name || 'P0 (Manual)' },
      p1: { kind: 'human', label: restored.pl[1]?.name || 'P1 (Manual)' },
      width: restored.W,
      height: restored.H,
      seed: restored.seed,
      maxTurns: restored.cfg.max_turns,
      mapLabel: `Takeover T${t} (${restored.W}×${restored.H})`,
      hotseatPrivacy: false,
      enforceTurnTimer: false,
    });
    setActivePlayer(0);
    setFogMode(0);
    setHumanInputs([createTurnInput(), createTurnInput()]);
    setStandingOrders([new Map(), new Map()]);
    pushToast(`Took manual control at Turn ${t}`);
  };

  const activeInput = controllingSeat !== null ? humanInputs[controllingSeat] : createTurnInput();
  const selectedRover = controlledRovers.find(r => r.id === selectedRoverId) ?? null;

  // Adjacent enemies & adjacent friendly rovers for 1-click direct Attack / Transfer buttons
  const adjacentEnemies = useMemo(() => {
    if (!selectedRover) return [];
    return visibleEnemies.filter(e => Math.abs(e.x - selectedRover.x) + Math.abs(e.y - selectedRover.y) === 1);
  }, [selectedRover, visibleEnemies]);

  const nearbyEnemies = useMemo(() => {
    if (!selectedRover) return [];
    return visibleEnemies
      .filter(e => Math.abs(e.x - selectedRover.x) + Math.abs(e.y - selectedRover.y) > 1)
      .sort(
        (a, b) =>
          Math.abs(a.x - selectedRover.x) +
          Math.abs(a.y - selectedRover.y) -
          (Math.abs(b.x - selectedRover.x) + Math.abs(b.y - selectedRover.y))
      )
      .slice(0, 3);
  }, [selectedRover, visibleEnemies]);

  const adjacentAllies = useMemo(() => {
    if (!selectedRover) return [];
    return controlledRovers.filter(
      a => a.id !== selectedRover.id && Math.abs(a.x - selectedRover.x) + Math.abs(a.y - selectedRover.y) === 1
    );
  }, [selectedRover, controlledRovers]);

  // Manual queue helpers (also supports instant direct trigger when instantEnabled)
  const setSelectedAction = useCallback(
    (roverId: number, action: Action | null) => {
      if (controllingSeat === null || isInspectingPast) return;
      if (instantEnabled && action) {
        void executeDirectSingleTurn({ roverId, action });
        return;
      }
      setHumanInputs(prev => {
        const next: [TurnInput, TurnInput] = [
          { ...prev[0], acts: new Map(prev[0].acts) },
          { ...prev[1], acts: new Map(prev[1].acts) },
        ];
        if (action) next[controllingSeat].acts.set(roverId, action);
        else next[controllingSeat].acts.delete(roverId);
        return next;
      });
      setStandingOrders(prev => {
        const m0 = new Map(prev[0]);
        const m1 = new Map(prev[1]);
        if (controllingSeat === 0) m0.delete(roverId);
        else m1.delete(roverId);
        return [m0, m1];
      });
      if (action) sfx.order();
    },
    [controllingSeat, isInspectingPast, instantEnabled, executeDirectSingleTurn]
  );

  const toggleSpawn = (cls: Cls) => {
    if (controllingSeat === null || isInspectingPast || !currentSeatAlive) return;
    if (instantEnabled) {
      void executeDirectSingleTurn({ spawn: cls });
      return;
    }
    setHumanInputs(prev => {
      const next: [TurnInput, TurnInput] = [
        { ...prev[0], acts: new Map(prev[0].acts) },
        { ...prev[1], acts: new Map(prev[1].acts) },
      ];
      next[controllingSeat].spawn = next[controllingSeat].spawn === cls ? -1 : cls;
      return next;
    });
    sfx.order();
  };

  const toggleUpgrade = (up: Up) => {
    if (controllingSeat === null || isInspectingPast || !currentSeatAlive) return;
    if (instantEnabled) {
      void executeDirectSingleTurn({ upgrade: up });
      return;
    }
    setHumanInputs(prev => {
      const next: [TurnInput, TurnInput] = [
        { ...prev[0], acts: new Map(prev[0].acts) },
        { ...prev[1], acts: new Map(prev[1].acts) },
      ];
      next[controllingSeat].upgrade = next[controllingSeat].upgrade === up ? -1 : up;
      return next;
    });
    sfx.order();
  };

  const assignAutoMine = (rv: Rover) => {
    if (controllingSeat === null || rv.cls === Cls.CARRIER) return;
    setStandingOrders(prev => {
      const m0 = new Map(prev[0]);
      const m1 = new Map(prev[1]);
      (controllingSeat === 0 ? m0 : m1).set(rv.id, { kind: 'automine', state: 'mine' });
      return [m0, m1];
    });
    pushToast(`Rover #${rv.id} set to Auto-Mine loop`);
  };

  // Board click handler — Direct destination march in Instant mode, contextual in Batch/2P mode!
  const handleTileClick = (x: number, y: number) => {
    if (isInspectingPast || controllingSeat === null || !currentSeatAlive) return;
    if (marchingLabel) {
      cancelMarch();
      return;
    }

    const curTurn = activeReplay.turns[latestTurn];
    const clickedOwn = controlledRovers.find(r => r.x === x && r.y === y);

    if (actionMode === 'transfer' && selectedRover) {
      if (
        clickedOwn &&
        clickedOwn.id !== selectedRover.id &&
        Math.abs(clickedOwn.x - selectedRover.x) + Math.abs(clickedOwn.y - selectedRover.y) <= 1
      ) {
        setSelectedAction(selectedRover.id, { kind: 'T', target: clickedOwn.id });
        setActionMode('auto');
        return;
      }
    }

    if (clickedOwn && !(selectedRover && selectedRover.id === clickedOwn.id && actionMode === 'auto')) {
      setSelectedRoverId(clickedOwn.id);
      setActionMode('auto');
      setCustomDraft(null);
      sfx.click();
      return;
    }

    if (!selectedRover) return;

    // Custom Path Drawing Mode: append / undo / execute exact user-drawn route
    if (pathMode === 'custom' && actionMode === 'auto') {
      if (activeReplay.rock[y * activeReplay.width + x] === '1') return;
      const cellIdx = y * activeReplay.width + x;
      const startCell = selectedRover.y * activeReplay.width + selectedRover.x;
      setCustomDraft(prev => {
        const base =
          prev && prev.roverId === selectedRover.id && prev.cells.length > 0
            ? [...prev.cells]
            : [startCell];
        if (base[base.length - 1] === cellIdx) {
          if (base.length > 1) base.pop();
          return base.length > 1 ? { roverId: selectedRover.id, cells: base } : null;
        }
        // Trace Manhattan orthogonal steps automatically from last cell to (x,y) so user path stays visible tile-by-tile
        let cx = base[base.length - 1] % activeReplay.width;
        let cy = Math.floor(base[base.length - 1] / activeReplay.width);
        let guard = 0;
        while ((cx !== x || cy !== y) && guard++ < 80) {
          const stepX = cx < x ? 1 : cx > x ? -1 : 0;
          const stepY = cy < y ? 1 : cy > y ? -1 : 0;
          // Prefer non-rock step along longer axis first
          const tryA: [number, number] = Math.abs(x - cx) >= Math.abs(y - cy) ? [cx + stepX, cy] : [cx, cy + stepY];
          const tryB: [number, number] = Math.abs(x - cx) >= Math.abs(y - cy) ? [cx, cy + stepY] : [cx + stepX, cy];
          const okA = activeReplay.rock[tryA[1] * activeReplay.width + tryA[0]] !== '1';
          const okB = (tryB[0] !== cx || tryB[1] !== cy) && activeReplay.rock[tryB[1] * activeReplay.width + tryB[0]] !== '1';
          if (okA) {
            [cx, cy] = tryA;
            base.push(cy * activeReplay.width + cx);
          } else if (okB) {
            [cx, cy] = tryB;
            base.push(cy * activeReplay.width + cx);
          } else {
            // Fall back to endpoint checkpoint if rock blocks straight L-segment
            base.push(cellIdx);
            break;
          }
        }
        return { roverId: selectedRover.id, cells: base };
      });
      sfx.order();
      return;
    }

    const dist = Math.abs(x - selectedRover.x) + Math.abs(y - selectedRover.y);

    // Clicked own tile -> Mine!
    if (x === selectedRover.x && y === selectedRover.y) {
      const cellIdx = y * activeReplay.width + x;
      const ix = new ReplayIndex(activeReplay);
      const oreHere =
        isRemote && remoteSession?.snap.memory ? remoteSession.snap.memory.ore[cellIdx] : ix.oreAt(latestTurn)[cellIdx];
      if (selectedRover.cls !== Cls.CARRIER && oreHere > 0) {
        setSelectedAction(selectedRover.id, { kind: 'X' });
      } else if (!instantEnabled) {
        setSelectedAction(selectedRover.id, null);
      }
      return;
    }

    // Clicked enemy rover
    const clickedEnemy = curTurn.rovers.find(rv => rv[1] !== controllingSeat && rv[2] === x && rv[3] === y);
    if (clickedEnemy) {
      if (dist === 1) {
        setSelectedAction(selectedRover.id, { kind: 'A', target: clickedEnemy[0] });
        setActionMode('auto');
        return;
      }
      if (instantEnabled) {
        void runDirectMoveTo(selectedRover.id, x, y, clickedEnemy[0]);
        return;
      }
    }

    // Clicked walkable tile (adjacent OR distant!)
    if (activeReplay.rock[y * activeReplay.width + x] === '1') return;
    const enemyVault = activeReplay.vaults
      .slice(0, activeReplay.num_players)
      .some(([vx, vy], p) => p !== controllingSeat && vx === x && vy === y);
    if (enemyVault) return;

    if (dist === 1 && actionMode === 'auto') {
      for (let d = 0; d < 4; d++) {
        if (selectedRover.x + DX[d] === x && selectedRover.y + DY[d] === y) {
          setSelectedAction(selectedRover.id, { kind: 'M', dir: d });
          return;
        }
      }
    } else if (dist > 1 && actionMode === 'auto') {
      if (instantEnabled) {
        void runDirectMoveTo(selectedRover.id, x, y);
      } else {
        // Queue multi-turn BFS waypoint even on left-click in Batch/2P!
        setStandingOrders(prev => {
          const m0 = new Map(prev[0]);
          const m1 = new Map(prev[1]);
          (controllingSeat === 0 ? m0 : m1).set(selectedRover.id, { kind: 'goto', tx: x, ty: y });
          return [m0, m1];
        });
        pushToast(`Rover #${selectedRover.id} waypoint → (${x}, ${y})`);
      }
    }
  };

  const handleTileRightClick = (x: number, y: number) => {
    if (isInspectingPast || controllingSeat === null || !selectedRover) return;
    if (activeReplay.rock[y * activeReplay.width + x] === '1') return;
    setStandingOrders(prev => {
      const m0 = new Map(prev[0]);
      const m1 = new Map(prev[1]);
      (controllingSeat === 0 ? m0 : m1).set(selectedRover.id, { kind: 'goto', tx: x, ty: y });
      return [m0, m1];
    });
    pushToast(`Rover #${selectedRover.id} Auto-Waypoint → (${x}, ${y})`);
  };

  // Keyboard shortcuts
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (showSetup || showRules || curtainFor !== null) return;
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

      if (e.key === 'Escape') {
        if (marchingLabel) {
          e.preventDefault();
          cancelMarch();
          return;
        }
        if (shopOpen) {
          e.preventDefault();
          setShopOpen(false);
          return;
        }
        if (isFullscreen && !document.fullscreenElement) {
          e.preventDefault();
          setIsFullscreen(false);
          return;
        }
      }

      if (e.key === 'Enter' || (e.key === ' ' && !uploadedReplay && matchCfg.mode !== 'aivai')) {
        e.preventDefault();
        handleEndTurnClick();
        return;
      }
      if (uploadedReplay && e.key === ' ') {
        e.preventDefault();
        setReplayPlaying(p => !p);
        return;
      }
      if (controllingSeat === null || isInspectingPast || !selectedRover) return;

      const moveDir = (dir: number) => {
        const nx = selectedRover.x + DX[dir];
        const ny = selectedRover.y + DY[dir];
        if (nx < 0 || ny < 0 || nx >= activeReplay.width || ny >= activeReplay.height) return;
        if (activeReplay.rock[ny * activeReplay.width + nx] === '1') return;
        setSelectedAction(selectedRover.id, { kind: 'M', dir });
      };

      if (e.key === 'ArrowUp' || e.key === 'w' || e.key === 'W') {
        e.preventDefault();
        moveDir(0);
      } else if (e.key === 'ArrowRight' || e.key === 'd' || e.key === 'D') {
        e.preventDefault();
        moveDir(1);
      } else if (e.key === 'ArrowDown' || e.key === 's' || e.key === 'S') {
        e.preventDefault();
        moveDir(2);
      } else if (e.key === 'ArrowLeft' || e.key === 'a' || e.key === 'A') {
        e.preventDefault();
        moveDir(3);
      } else if (e.key === 'm' || e.key === 'M') {
        if (selectedRover.cls !== Cls.CARRIER) setSelectedAction(selectedRover.id, { kind: 'X' });
      } else if (e.key === 'g' || e.key === 'G') {
        if (instantEnabled && selectedRover.cls !== Cls.CARRIER) void runDirectMineUntilFull(selectedRover.id);
      } else if (e.key === 'f' || e.key === 'F') {
        if (instantEnabled && adjacentEnemies.length === 1) {
          setSelectedAction(selectedRover.id, { kind: 'A', target: adjacentEnemies[0].id });
        } else {
          setActionMode(m => (m === 'attack' ? 'auto' : 'attack'));
        }
      } else if (e.key === 'x' || e.key === 'X') {
        if (instantEnabled && adjacentAllies.length === 1) {
          setSelectedAction(selectedRover.id, { kind: 'T', target: adjacentAllies[0].id });
        } else {
          setActionMode(m => (m === 'transfer' ? 'auto' : 'transfer'));
        }
      } else if (e.key === 'q' || e.key === 'Q') {
        if (selectedRover.cls === Cls.SCOUT) {
          setSelectedAction(selectedRover.id, { kind: 'R' });
          sfx.scan();
        }
      } else if (e.key === 'p' || e.key === 'P') {
        setPathMode(m => (m === 'bfs' ? 'custom' : 'bfs'));
        setCustomDraft(null);
      } else if (e.key === 'e' || e.key === 'E') {
        assignAutoMine(selectedRover);
      } else if (e.key === 'r' || e.key === 'R') {
        setSelectedAction(selectedRover.id, null);
      } else if (e.key === '.' && instantEnabled) {
        void executeDirectSingleTurn({});
      } else if (e.key === 'Tab' && controlledRovers.length > 0) {
        e.preventDefault();
        const curIdx = controlledRovers.findIndex(r => r.id === selectedRover.id);
        setSelectedRoverId(controlledRovers[(curIdx + 1) % controlledRovers.length].id);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [
    showSetup,
    showRules,
    curtainFor,
    marchingLabel,
    cancelMarch,
    uploadedReplay,
    matchCfg.mode,
    controllingSeat,
    isInspectingPast,
    selectedRover,
    instantEnabled,
    adjacentEnemies,
    adjacentAllies,
    controlledRovers,
    activeReplay,
    handleEndTurnClick,
    setSelectedAction,
    runDirectMineUntilFull,
    executeDirectSingleTurn,
  ]);

  // Compute tactical overlay (including live BFS hoverPath preview!)
  const tactical: TacticalOverlay | undefined = useMemo(() => {
    const viewP = fogMode ?? controllingSeat ?? 0;
    const memSnap = isRemote && remoteSession?.snap.memory ? remoteSession.snap.memory : null;
    const localMem = !isRemote && !uploadedReplay ? memories[viewP] : null;

    if (isInspectingPast || controllingSeat === null) {
      return {
        selectedRoverId: null,
        activePlayer: viewP,
        hoverCell: null,
        actionMode: 'auto',
        queuedTargets: [],
        standingPaths: [],
        actionableMoves: [],
        memoryOre: memSnap ? memSnap.ore : localMem?.lastOre ?? null,
        memoryCoins: memSnap ? memSnap.coins : localMem?.lastCoins ?? null,
        exploredMask: memSnap ? memSnap.explored : localMem?.seenEver ?? null,
      };
    }

    const queuedTargets: TacticalOverlay['queuedTargets'] = [];
    for (const rv of controlledRovers) {
      const act = activeInput.acts.get(rv.id);
      if (!act) continue;
      if (act.kind === 'M' && act.dir !== undefined) {
        queuedTargets.push({ from: [rv.x, rv.y], to: [rv.x + DX[act.dir], rv.y + DY[act.dir]], kind: 'move' });
      } else if (act.kind === 'X') {
        queuedTargets.push({ from: [rv.x, rv.y], to: [rv.x, rv.y], kind: 'mine' });
      } else if (act.kind === 'R') {
        queuedTargets.push({ from: [rv.x, rv.y], to: [rv.x, rv.y], kind: 'scan' });
      } else if (act.kind === 'A' && act.target !== undefined) {
        const tgt = activeReplay.turns[latestTurn].rovers.find(t => t[0] === act.target);
        if (tgt) queuedTargets.push({ from: [rv.x, rv.y], to: [tgt[2], tgt[3]], kind: 'atk' });
      } else if (act.kind === 'T' && act.target !== undefined) {
        const tgt = controlledRovers.find(t => t.id === act.target);
        if (tgt) queuedTargets.push({ from: [rv.x, rv.y], to: [tgt.x, tgt.y], kind: 'xfer' });
      }
    }

    const boardView =
      isRemote && remoteSession
        ? buildRemoteBoardView(remoteSession.snap)
        : { board: game, mem: memories[controllingSeat] };

    const standingPaths: TacticalOverlay['standingPaths'] = [];
    const curOrders = standingOrders[controllingSeat];
    if (curOrders && curOrders.size > 0) {
        const blocked = new Set<number>();
        for (const rv of controlledRovers) {
          const ord = curOrders.get(rv.id);
          if (!ord) continue;
          if (ord.kind === 'goto') {
            const pCells = bfsPath(
              boardView.board,
              boardView.mem,
              rv.x,
              rv.y,
              (gx, gy) => gx === ord.tx && gy === ord.ty,
              blocked
            );
            if (pCells.length > 0) {
              standingPaths.push({
                color: PLAYER_COLORS[controllingSeat] ?? '#338ced',
                cells: [rv.y * activeReplay.width + rv.x, ...pCells],
              });
            }
          } else if (ord.kind === 'path' && ord.cells.length > ord.cursor) {
            standingPaths.push({
              color: '#38bdf8',
              cells: [rv.y * activeReplay.width + rv.x, ...ord.cells.slice(ord.cursor)],
            });
          }
        }
      }

    const actionableMoves: TacticalOverlay['actionableMoves'] = [];
    if (selectedRover) {
      const curTurn = activeReplay.turns[latestTurn];
      for (let d = 0; d < 4; d++) {
        const nx = selectedRover.x + DX[d];
        const ny = selectedRover.y + DY[d];
        if (nx < 0 || ny < 0 || nx >= activeReplay.width || ny >= activeReplay.height) continue;
        const ci = ny * activeReplay.width + nx;
        if (activeReplay.rock[ci] === '1') continue;
        const enemy = curTurn.rovers.find(rv => rv[1] !== controllingSeat && rv[2] === nx && rv[3] === ny);
        const ally = controlledRovers.find(rv => rv.id !== selectedRover.id && rv.x === nx && rv.y === ny);
        if (actionMode === 'transfer') {
          if (ally) actionableMoves.push({ x: nx, y: ny, kind: 'xfer' });
        } else if (actionMode === 'attack') {
          if (enemy) actionableMoves.push({ x: nx, y: ny, kind: 'atk' });
        } else if (enemy) {
          actionableMoves.push({ x: nx, y: ny, kind: 'atk' });
        } else if (!ally) {
          const isPortal = activeReplay.portals.some(([a, b]) => a === ci || b === ci);
          actionableMoves.push({ x: nx, y: ny, kind: isPortal ? 'portal' : 'move' });
        }
      }
    }

    return {
      selectedRoverId,
      activePlayer: controllingSeat,
      hoverCell: null,
      actionMode,
      queuedTargets,
      standingPaths,
      customPath: customDraft && customDraft.roverId === selectedRoverId ? customDraft.cells : undefined,
      actionableMoves,
      memoryOre: memSnap ? memSnap.ore : localMem?.lastOre ?? null,
      memoryCoins: memSnap ? memSnap.coins : localMem?.lastCoins ?? null,
      exploredMask: memSnap ? memSnap.explored : localMem?.seenEver ?? null,
    };
  }, [
    fogMode,
    controllingSeat,
    isRemote,
    remoteSession,
    uploadedReplay,
    memories,
    isInspectingPast,
    controlledRovers,
    activeInput,
    activeReplay,
    latestTurn,
    standingOrders,
    game,
    selectedRoverId,
    selectedRover,
    actionMode,
    customDraft,
  ]);

  // Separate lightweight BFS hoverPath memo so pointer motion only redraws the tiny overlay canvas
  const hoverPath: number[] | undefined = useMemo(() => {
    if (isInspectingPast || controllingSeat === null) return undefined;
    if (!selectedRover || !hoverCell || actionMode !== 'auto' || pathMode !== 'bfs' || marchingLabel) return undefined;
    const [hx, hy] = hoverCell;
    const dist = Math.abs(hx - selectedRover.x) + Math.abs(hy - selectedRover.y);
    if (dist < 2 || activeReplay.rock[hy * activeReplay.width + hx] === '1') return undefined;
    const boardView =
      isRemote && remoteSession
        ? buildRemoteBoardView(remoteSession.snap)
        : { board: game, mem: memories[controllingSeat] };
    const blocked = new Set<number>();
    for (const rv of controlledRovers) if (rv.id !== selectedRover.id) blocked.add(rv.y * activeReplay.width + rv.x);
    let pts = bfsPath(boardView.board, boardView.mem, selectedRover.x, selectedRover.y, (gx, gy) => gx === hx && gy === hy, blocked, true);
    if (pts.length === 0) {
      pts = bfsPath(boardView.board, boardView.mem, selectedRover.x, selectedRover.y, (gx, gy) => gx === hx && gy === hy, blocked, false);
    }
    return pts.length >= 2 ? [selectedRover.y * activeReplay.width + selectedRover.x, ...pts] : undefined;
  }, [
    isInspectingPast,
    controllingSeat,
    selectedRover,
    hoverCell,
    actionMode,
    pathMode,
    marchingLabel,
    activeReplay,
    isRemote,
    remoteSession,
    game,
    memories,
    controlledRovers,
  ]);

  const arenaEval = activeArena ? activeArena.evaluate(game) : null;
  const localOver = game.gameOver() || Boolean(arenaEval?.won || arenaEval?.lost);
  const arenaOutcome = useMemo(() => {
    if (!activeArena || !arenaEval) return null;
    const nextScenario = ARENA_SCENARIOS.find(s => s.order === activeArena.order + 1);
    return {
      title: activeArena.title,
      won: arenaEval.won,
      lost: arenaEval.lost,
      reason: arenaEval.outcomeReason,
      turns: game.turn,
      hasNext: Boolean(nextScenario),
      onNext: nextScenario ? () => handleStartArena(nextScenario.id) : undefined,
      onExit: handleExitArena,
    };
  }, [activeArena, arenaEval, game.turn, handleStartArena, handleExitArena]);
  const statusTags: (ScoreboardStatusTag | null)[] = useMemo(() => {
    if (isRemote && remoteSession) {
      return remoteSession.snap.players.map(pl => {
        if (!pl.joined) return { label: 'Waiting', tone: 'wait' };
        if (!pl.connected) return { label: 'Offline', tone: 'warn' };
        if (pl.locked) return { label: 'Locked', tone: 'ok' };
        return { label: 'Thinking', tone: 'wait' };
      });
    }
    return activeReplay.players.map((_, p) => {
      if (matchCfg.mode === 'hvh' && p === activePlayer && !localOver) return { label: 'Turn', tone: 'ok' };
      if ((matchCfg.mode === 'hvai' || matchCfg.mode === 'solo') && p === controllingSeat && !localOver) {
        return { label: instantEnabled ? 'Direct' : 'Batch', tone: 'ok' };
      }
      return null;
    });
  }, [isRemote, remoteSession, activeReplay.players, matchCfg.mode, activePlayer, localOver, controllingSeat, instantEnabled]);

  const curTurnData = activeReplay.turns[latestTurn];
  const cfg = activeReplay.config;
  const seatBank = controllingSeat !== null ? curTurnData?.banks[controllingSeat] ?? 0 : 0;
  const seatLevels = controllingSeat !== null ? curTurnData?.levels[controllingSeat] ?? [0, 0, 0, 0, 0] : [0, 0, 0, 0, 0];
  const seatRoversCount = controllingSeat !== null ? controlledRovers.length : 0;
  const vaultCoords = controllingSeat !== null ? activeReplay.vaults[controllingSeat] : [0, 0];
  const vaultOccupied =
    controllingSeat !== null &&
    (curTurnData?.rovers.some(r => r[2] === vaultCoords[0] && r[3] === vaultCoords[1]) ?? false);

  const clsCosts = [
    cfg.spawn_cost ?? 50,
    cfg.miner_cost ?? 40,
    cfg.carrier_cost ?? 60,
    cfg.scout_cost ?? 30,
  ];
  const queuedSpawnCost = activeInput.spawn >= 0 ? clsCosts[activeInput.spawn] : 0;
  const queuedUpCost =
    activeInput.upgrade >= 0 ? upgradeCost(game.cfg, (seatLevels[activeInput.upgrade] ?? 0) + 1) : 0;
  const availBank = Math.max(0, seatBank - queuedSpawnCost - queuedUpCost);

  const ixLive = useMemo(() => new ReplayIndex(activeReplay), [activeReplay]);
  const selectedOreHere = useMemo(() => {
    if (!selectedRover || controllingSeat === null) return 0;
    const ci = selectedRover.y * activeReplay.width + selectedRover.x;
    return isRemote && remoteSession?.snap.memory ? remoteSession.snap.memory.ore[ci] : ixLive.oreAt(latestTurn)[ci];
  }, [selectedRover, controllingSeat, activeReplay.width, isRemote, remoteSession, ixLive, latestTurn]);

  const downloadReplay = () => {
    const blob = new Blob([JSON.stringify(activeReplay, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `code-conquest-turn${latestTurn}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const copyShareUrl = () => {
    if (!remoteSession) return;
    const url = `${window.location.origin}${window.location.pathname}?room=${encodeURIComponent(remoteSession.code)}`;
    navigator.clipboard?.writeText(url).then(
      () => pushToast(`Copied share link for Room ${remoteSession.code}`),
      () => pushToast(`Share code: ${remoteSession.code}`)
    );
  };

  const handleRematch = async () => {
    cancelMarch();
    if (activeArena) {
      handleStartArena(activeArena.id);
      return;
    }
    if (isRemote && remoteSession) {
      try {
        const res = await rematchRemoteRoom(remoteSession.code, remoteSession.token, { swapSeats: false });
        setRemoteSession(prev => (prev ? { ...prev, snap: res.snapshot } : prev));
        setBannerClosed(false);
      } catch (err) {
        pushToast((err as Error).message);
      }
      return;
    }
    handleStartLocalMatch({ ...matchCfg, seed: ((matchCfg.seed * 1664525 + 1013904223) >>> 0) % 999999 + 1 });
  };

  const cycleNextRover = useCallback(() => {
    if (controlledRovers.length === 0) return;
    if (!selectedRoverId) {
      setSelectedRoverId(controlledRovers[0].id);
      return;
    }
    const idx = controlledRovers.findIndex(r => r.id === selectedRoverId);
    setSelectedRoverId(controlledRovers[(idx + 1) % controlledRovers.length].id);
  }, [controlledRovers, selectedRoverId]);

  const queuedShopCount = (activeInput.spawn >= 0 ? 1 : 0) + (activeInput.upgrade >= 0 ? 1 : 0);

  return (
    <div className="cc-app">
      {/* Slim Command Header (auto-hidden in Fullscreen so map fills 100%) */}
      {!isFullscreen && (
        <header className="cc-topbar">
          <div className="cc-brand">
            <span className="cc-brand-dot" />
            <span className="cc-brand-title">Code Conquest</span>
          </div>

          {(() => {
            const safeT = Math.max(0, Math.min(activeReplay.turns.length - 1, displayTurn));
            const T = activeReplay.turns[safeT];
            const aliveBanks = T.banks.filter((_, p) => Boolean(T.alive[p]));
            const lead = aliveBanks.length > 0 ? Math.max(...aliveBanks) : 0;
            const maxLvl = cfg.max_level ?? 3;
            return (
              <div className="cc-score-inline">
                {activeReplay.players.map((name, p) => {
                  const rovers = T.rovers.filter(r => r[1] === p);
                  const cargo = rovers.reduce((s, r) => s + r[5], 0);
                  const alive = Boolean(T.alive[p]);
                  const leading = alive && T.banks[p] === lead && activeReplay.num_players > 1;
                  const tag = statusTags[p];
                  return (
                    <div
                      key={p}
                      className={`cc-score-chip ${leading ? 'lead' : ''} ${alive ? '' : 'dead'}`}
                      style={{ ['--pc' as string]: PLAYER_COLORS[p] ?? '#338ced' }}
                      title={`${name} · ${rovers.length} rovers · ${cargo} cargo · ${UP_NAMES.map(
                        (u, i) => `${u} Lv${T.levels[p][i]}/${maxLvl}`
                      ).join(' · ')}`}
                    >
                      <Emblem p={p} size={13} />
                      <span className="cc-score-chip-name">{name}</span>
                      <span className="cc-score-chip-bank">{T.banks[p].toLocaleString()}</span>
                      <span className="cc-score-chip-meta">
                        {rovers.length}u · {cargo}c
                      </span>
                      {tag && tag.tone === 'ok' && <span className="cc-seat-pill cc-seat-ok">{tag.label}</span>}
                    </div>
                  );
                })}
              </div>
            );
          })()}

          <div className="cc-top-actions">
            <span className="cc-pill" title="Current map and match seed">
              {matchCfg.mapLabel}
            </span>
            {isRemote && remoteSession && (
              <button className="cc-pill cc-pill-room" onClick={copyShareUrl} title="Copy room invite link">
                Room <strong>{remoteSession.code}</strong> · {remoteSession.connected ? 'Live' : 'Sync'} · Invite
              </button>
            )}
            {remoteCountdownSec !== null && <span className="cc-pill">{remoteCountdownSec}s</span>}
            {uploadedReplay && <span className="cc-pill">Replay</span>}

            <button
              className={`cc-btn cc-btn-sm ${activeArena ? 'on' : ''}`}
              onClick={() => setShowArenaModal(true)}
              title="Play bite-sized missions for mining, scanning, combat, portals, and raids"
            >
              Training ({Object.keys(clearedArenas).length}/{ARENA_SCENARIOS.length})
            </button>
            <button
              className="cc-btn cc-btn-sm cc-btn-primary"
              onClick={() => {
                setInitialRoomCode('');
                setShowSetup(true);
              }}
            >
              Play / Bot
            </button>
            <button className="cc-btn cc-btn-sm" onClick={() => setShowRules(true)}>
              Rules
            </button>
            <button className="cc-btn cc-btn-sm" onClick={downloadReplay} title="Export match replay.json">
              Export
            </button>
            <button
              className="cc-btn cc-btn-sm"
              onClick={() => {
                const next = !soundOn;
                setSoundOn(next);
                sfx.enabled = next;
              }}
              title="Toggle sound effects"
              aria-label="Toggle sound effects"
            >
              {soundOn ? '🔊' : '🔇'}
            </button>
          </div>
        </header>
      )}

      {/* Full-Viewport Stage + Collapsible Right Analytics Drawer */}
      <main className="cc-workspace">
        <div className="cc-stage-center">
          {activeArena && !uploadedReplay && (() => {
            const ev = activeArena.evaluate(game);
            const nextScenario = ARENA_SCENARIOS.find(s => s.order === activeArena.order + 1);
            return (
              <div className="cc-mission-strip">
                <span className="cc-pill">Mission #{activeArena.order} · {activeArena.mechanicTag}</span>
                <strong>{activeArena.title}</strong>
                <span className={ev.won ? 'up' : ev.lost ? 'down' : 'cc-gold'}>
                  <b>{ev.won ? 'CLEARED!' : ev.lost ? 'FAILED' : ev.progressText}</b>
                </span>
                <span className="cc-dim small" style={{ flex: 1, minWidth: 180 }}>
                  {activeArena.objective} · <i>{activeArena.hint}</i>
                </span>
                <div className="cc-row">
                  <button className="cc-btn cc-btn-sm" onClick={() => handleStartArena(activeArena.id)}>
                    ↻ Retry
                  </button>
                  {nextScenario && (
                    <button
                      className={`cc-btn cc-btn-sm ${ev.won ? 'cc-btn-primary' : ''}`}
                      onClick={() => handleStartArena(nextScenario.id)}
                    >
                      Next →
                    </button>
                  )}
                  <button className="cc-btn cc-btn-sm" onClick={() => setShowArenaModal(true)}>
                    Missions
                  </button>
                  <button className="cc-btn cc-btn-sm" onClick={handleExitArena}>
                    Exit
                  </button>
                </div>
              </div>
            );
          })()}

          <GameBoard
            replay={activeReplay}
            viewTurn={displayTurn}
            animateTransitionKey={animNonce}
            fog={isRemote && remoteSession && !remoteSession.snap.fullView ? remoteSession.snap.seat : fogMode}
            canToggleFog={!(isRemote && remoteSession && !remoteSession.snap.fullView)}
            activeSeat={controllingSeat ?? 0}
            onChangeFog={setFogMode}
            showHazards={showHazards}
            tactical={tactical}
            hoverPath={hoverPath}
            bannerClosed={bannerClosed}
            arenaOutcome={arenaOutcome}
            onCloseBanner={() => setBannerClosed(true)}
            onRematch={uploadedReplay ? undefined : handleRematch}
            onTileClick={handleTileClick}
            onTileRightClick={handleTileRightClick}
            onHoverCell={setHoverCell}
            drawerOpen={drawerOpen}
            onToggleDrawer={() => setDrawerOpen(o => !o)}
            isFullscreen={isFullscreen}
            onToggleFullscreen={() => void toggleFullscreen()}
          />

          {toastMsg && <div className="cc-toast-float">{toastMsg}</div>}

          {/* Floating Undisturbable Bottom Dock Overlay */}
          <div className="cc-floating-dock-wrap">
            {/* Pop-Up Vault Build & Upgrades Tray */}
            {shopOpen && controllingSeat !== null && !uploadedReplay && !isInspectingPast && (
              <div className="cc-shop-popover" role="region" aria-label="Build and Upgrades">
                <div className="cc-shop-pop-row">
                  <span className="cc-dim small" title="Ore in your Vault / Alive rovers">
                    Vault <b className="cc-gold">{availBank} ore</b> · {seatRoversCount}/{cfg.max_rovers ?? 40}
                  </span>

                  {([Cls.STANDARD, Cls.MINER, Cls.CARRIER, Cls.SCOUT] as const).map(cls => {
                    const cost = clsCosts[cls];
                    const selected = activeInput.spawn === cls;
                    return (
                      <button
                        key={cls}
                        className={`cc-vault-chip ${selected ? 'on' : ''}`}
                        disabled={
                          busy ||
                          Boolean(marchingLabel) ||
                          !currentSeatAlive ||
                          vaultOccupied ||
                          seatRoversCount >= (cfg.max_rovers ?? 40) ||
                          (!selected && availBank < cost)
                        }
                        onClick={() => toggleSpawn(cls)}
                        title={
                          vaultOccupied ? 'Move rover off vault tile first to spawn' : `Build ${CLS_NAMES[cls]} (${cost} ore)`
                        }
                      >
                        <RoverIcon p={controllingSeat} cls={cls} size={14} />
                        <span>{CLASS_SHORT[cls]}</span>
                        <span className="cc-gold mono">{cost}</span>
                      </button>
                    );
                  })}

                  <button
                    className="cc-btn cc-btn-sm"
                    style={{ marginLeft: 'auto' }}
                    onClick={() => setShopOpen(false)}
                    aria-label="Close build tray"
                  >
                    ✕
                  </button>
                </div>

                <div className="cc-shop-pop-row">
                  <span className="cc-dim small">Upgrades:</span>
                  {([
                    [Up.CARGO, 'Cargo', `+${cfg.up_cargo ?? 30} cap`],
                    [Up.DRILL, 'Drill', `+${cfg.up_mine ?? 5} mine`],
                    [Up.ARMOR, 'Armor', `+${cfg.up_hp ?? 40} HP`],
                    [Up.WEAPON, 'Weapon', `+${cfg.up_attack ?? 10} atk`],
                    [Up.SENSOR, 'Sensor', `+${cfg.up_vision ?? 1} sight`],
                  ] as const).map(([up, label, perk]) => {
                    const curLvl = seatLevels[up] ?? 0;
                    const isQueued = activeInput.upgrade === up;
                    const maxLvl = cfg.max_level ?? 3;
                    const cost = upgradeCost(game.cfg, curLvl + 1);
                    return (
                      <button
                        key={up}
                        className={`cc-vault-chip ${isQueued ? 'on' : ''}`}
                        disabled={
                          busy ||
                          Boolean(marchingLabel) ||
                          !currentSeatAlive ||
                          (!isQueued && (curLvl >= maxLvl || availBank < cost))
                        }
                        onClick={() => toggleUpgrade(up)}
                        title={`Upgrade ${label} (${perk}) from Lv${curLvl} to Lv${curLvl + 1} for ${cost} ore`}
                      >
                        <span>
                          {label} <span className="cc-dim">Lv{curLvl}</span>
                        </span>
                        <span className="cc-gold mono">{curLvl >= maxLvl ? 'MAX' : `${cost}`}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Main Slim Floating Action Dock */}
            {controllingSeat !== null && !uploadedReplay && !isInspectingPast && (
              <div className="cc-dock-bar">
                {marchingLabel ? (
                  <>
                    <span className="cc-gold small">
                      <b>{marchingLabel}</b>
                    </span>
                    <button className="cc-btn cc-btn-sm cc-btn-danger" onClick={cancelMarch} title="Stop route (Esc)">
                      Stop
                    </button>
                  </>
                ) : selectedRover ? (
                  <button
                    className="cc-unit-chip"
                    onClick={cycleNextRover}
                    title={`Click or press Tab to cycle rovers · (${selectedRover.x}, ${selectedRover.y})`}
                  >
                    <RoverIcon p={controllingSeat} cls={selectedRover.cls} size={15} />
                    <span>
                      <b>#{selectedRover.id}</b> · {selectedRover.hp} HP · {selectedRover.cargo}c
                      {selectedRover.stuck ? <b className="cc-portal"> · Oil</b> : ''}
                    </span>
                  </button>
                ) : (
                  <span className="cc-dim small">Build a rover</span>
                )}

                <span className="cc-dock-divider" />

                {adjacentEnemies.map(enemy => (
                  <button
                    key={`atk-${enemy.id}`}
                    className="cc-btn cc-btn-sm cc-btn-danger"
                    disabled={Boolean(marchingLabel) || busy}
                    onClick={() => selectedRover && setSelectedAction(selectedRover.id, { kind: 'A', target: enemy.id })}
                    title="Attack adjacent enemy rover immediately (Hotkey: F)"
                  >
                    ⚔ Attack #{enemy.id}
                  </button>
                ))}
                {instantEnabled &&
                  adjacentEnemies.length === 0 &&
                  nearbyEnemies.slice(0, 2).map(enemy => {
                    const d = Math.abs(enemy.x - selectedRover!.x) + Math.abs(enemy.y - selectedRover!.y);
                    return (
                      <button
                        key={`hunt-${enemy.id}`}
                        className="cc-btn cc-btn-sm cc-btn-danger"
                        disabled={Boolean(marchingLabel) || busy}
                        onClick={() => selectedRover && void runDirectMoveTo(selectedRover.id, enemy.x, enemy.y, enemy.id)}
                        title="Move into attack range (stops if intercepted)"
                      >
                        ⚔ Chase #{enemy.id} ({d})
                      </button>
                    );
                  })}
                {adjacentAllies.map(ally => (
                  <button
                    key={`xfer-${ally.id}`}
                    className="cc-btn cc-btn-sm cc-btn-active"
                    disabled={Boolean(marchingLabel) || busy || (selectedRover?.cargo ?? 0) <= 0}
                    onClick={() => selectedRover && setSelectedAction(selectedRover.id, { kind: 'T', target: ally.id })}
                    title="Transfer cargo to adjacent friendly rover (Hotkey: X)"
                  >
                    ⇄ Give #{ally.id}
                  </button>
                ))}

                <button
                  className="cc-btn cc-btn-sm"
                  disabled={!selectedRover || selectedRover.cls === Cls.CARRIER || selectedOreHere <= 0 || busy}
                  onClick={() => selectedRover && setSelectedAction(selectedRover.id, { kind: 'X' })}
                  title="Mine crystal for 1 turn (Hotkey: M)"
                >
                  Mine
                </button>
                {instantEnabled && (
                  <button
                    className="cc-btn cc-btn-sm cc-btn-primary"
                    disabled={!selectedRover || selectedRover.cls === Cls.CARRIER || selectedOreHere <= 0 || busy}
                    onClick={() => selectedRover && void runDirectMineUntilFull(selectedRover.id)}
                    title="Mine continuously until cargo is full (Hotkey: G)"
                  >
                    Mine Full
                  </button>
                )}
                {selectedRover?.cls === Cls.SCOUT && (
                  <button
                    className="cc-btn cc-btn-sm"
                    disabled={busy}
                    onClick={() => {
                      setSelectedAction(selectedRover.id, { kind: 'R' });
                      sfx.scan();
                    }}
                    title="Reveal concealed mines within radius 6 (Hotkey: Q)"
                  >
                    Scan
                  </button>
                )}
                {selectedRover && selectedRover.cls !== Cls.CARRIER && (
                  <button
                    className="cc-btn cc-btn-sm"
                    disabled={busy}
                    onClick={() => assignAutoMine(selectedRover)}
                    title="Automatically gather ore and return to Vault (Hotkey: E)"
                  >
                    Auto-Mine
                  </button>
                )}
                {!instantEnabled && (
                  <>
                    <button
                      className={`cc-btn cc-btn-sm ${actionMode === 'attack' ? 'on' : ''}`}
                      disabled={!selectedRover || busy}
                      onClick={() => setActionMode(m => (m === 'attack' ? 'auto' : 'attack'))}
                      title="Click adjacent enemy to attack (Hotkey: F)"
                    >
                      Attack
                    </button>
                    <button
                      className={`cc-btn cc-btn-sm ${actionMode === 'transfer' ? 'on' : ''}`}
                      disabled={!selectedRover || busy}
                      onClick={() => setActionMode(m => (m === 'transfer' ? 'auto' : 'transfer'))}
                      title="Click adjacent ally to give cargo (Hotkey: X)"
                    >
                      Transfer
                    </button>
                  </>
                )}

                <span className="cc-dock-divider" />

                <div className="cc-seg" role="group" aria-label="Route planning mode">
                  <button
                    className={pathMode === 'bfs' ? 'on' : ''}
                    onClick={() => {
                      setPathMode('bfs');
                      setCustomDraft(null);
                    }}
                    title="Click destination tile for shortest route"
                  >
                    Auto Path
                  </button>
                  <button
                    className={pathMode === 'custom' ? 'on' : ''}
                    onClick={() => setPathMode('custom')}
                    title="Click tiles step-by-step to draw your own route (Hotkey: P)"
                  >
                    Draw Path
                  </button>
                </div>

                {pathMode === 'custom' && customDraft && customDraft.cells.length >= 2 && (
                  <>
                    <button
                      className="cc-btn cc-btn-sm cc-btn-primary"
                      disabled={busy || Boolean(marchingLabel)}
                      onClick={() => {
                        const draft = customDraft;
                        setCustomDraft(null);
                        if (instantEnabled) {
                          void runDirectCustomPath(draft.roverId, draft.cells);
                        } else {
                          setStandingOrders(prev => {
                            const m0 = new Map(prev[0]);
                            const m1 = new Map(prev[1]);
                            (controllingSeat === 0 ? m0 : m1).set(draft.roverId, {
                              kind: 'path',
                              cells: draft.cells.slice(1),
                              cursor: 0,
                            });
                            return [m0, m1];
                          });
                          pushToast(`Queued ${draft.cells.length - 1}-step custom path for #${draft.roverId}`);
                        }
                      }}
                    >
                      {instantEnabled ? `Go (${customDraft.cells.length - 1}t)` : `Set (${customDraft.cells.length - 1}t)`}
                    </button>
                    <button
                      className="cc-btn cc-btn-sm"
                      onClick={() =>
                        setCustomDraft(d => (d && d.cells.length > 2 ? { ...d, cells: d.cells.slice(0, -1) } : null))
                      }
                    >
                      Undo
                    </button>
                    <button className="cc-btn cc-btn-sm" onClick={() => setCustomDraft(null)}>
                      Clear
                    </button>
                  </>
                )}

                {canUseDirectPlay && (
                  <div className="cc-seg" role="group" aria-label="Turn execution mode">
                    <button className={directPlay ? 'on' : ''} onClick={() => setDirectPlay(true)} title="Execute clicks immediately">
                      Direct
                    </button>
                    <button
                      className={!directPlay ? 'on' : ''}
                      onClick={() => {
                        cancelMarch();
                        setDirectPlay(false);
                      }}
                      title="Queue multiple units in a single simultaneous turn"
                    >
                      Plan Turn
                    </button>
                  </div>
                )}

                <span className="cc-dock-divider" />

                <button
                  className={`cc-btn cc-btn-sm ${shopOpen || queuedShopCount > 0 ? 'on' : ''}`}
                  onClick={() => setShopOpen(s => !s)}
                  title="Open Vault Build & Upgrades tray"
                >
                  Build · <span className="cc-gold mono">{availBank}</span>
                  {queuedShopCount > 0 ? ` (${queuedShopCount})` : ''}
                </button>

                {isRemote && remoteSession ? (
                  <button
                    className={`cc-btn cc-btn-sm ${remoteSession.snap.myLocked ? '' : 'cc-btn-primary'}`}
                    disabled={busy || remoteSession.snap.status !== 'playing' || !currentSeatAlive}
                    onClick={handleEndTurnClick}
                  >
                    {remoteSession.snap.myLocked ? 'Unlock' : 'Submit Turn'}
                  </button>
                ) : instantEnabled ? (
                  <button
                    className="cc-btn cc-btn-sm"
                    disabled={busy || localOver}
                    onClick={() => void executeDirectSingleTurn({})}
                    title="Advance 1 turn (Hotkey: .)"
                  >
                    Pass Turn
                  </button>
                ) : (
                  <button className="cc-btn cc-btn-sm cc-btn-primary" disabled={busy || localOver} onClick={handleEndTurnClick}>
                    {busy
                      ? 'Resolving...'
                      : matchCfg.mode === 'hvh' && activePlayer === 0 && !game.pl[1].eliminated
                      ? 'Next Player'
                      : 'End Turn'}
                  </button>
                )}
              </div>
            )}

            {/* Inspecting Past Banner in Floating Dock */}
            {isInspectingPast && controllingSeat !== null && !uploadedReplay && (
              <div className="cc-dock-bar">
                <span className="small">
                  Inspecting Turn <b>{displayTurn}</b> (Live: Turn <b>{latestTurn}</b>)
                </span>
                <button className="cc-btn cc-btn-sm cc-btn-primary" onClick={() => setScrubTurn(null)}>
                  Return to Live
                </button>
                {!isRemote && !localOver && (
                  <button className="cc-btn cc-btn-sm" onClick={handleTakeOverHere}>
                    Take Over Here
                  </button>
                )}
              </div>
            )}

            {/* Quick Playback Strip for Spectator / AIvAI / Uploaded Replay */}
            {(uploadedReplay || matchCfg.mode === 'aivai') && (
              <div className="cc-dock-bar">
                <div className="cc-buttons">
                  <button
                    className="cc-icon"
                    title="Jump to start"
                    onClick={() => {
                      cancelMarch();
                      setReplayPlaying(false);
                      if (uploadedReplay) setReplayTurnIdx(0);
                      else setScrubTurn(0);
                    }}
                  >
                    ⏮
                  </button>
                  <button
                    className="cc-icon"
                    title="Step back"
                    onClick={() => {
                      cancelMarch();
                      setReplayPlaying(false);
                      if (uploadedReplay) setReplayTurnIdx(Math.max(0, displayTurn - 1));
                      else setScrubTurn(Math.max(0, displayTurn - 1));
                    }}
                  >
                    ◀
                  </button>
                  <button
                    className="cc-play"
                    title={uploadedReplay ? 'Play / Pause Replay' : 'Auto-play AI match'}
                    onClick={() => {
                      if (uploadedReplay) {
                        if (displayTurn >= latestTurn) setReplayTurnIdx(0);
                        setReplayPlaying(p => !p);
                      } else {
                        setScrubTurn(null);
                        setAutoPlay(a => !a);
                      }
                    }}
                  >
                    {(uploadedReplay ? replayPlaying : autoPlay) ? '❚❚' : '▶'}
                  </button>
                  <button
                    className="cc-icon"
                    title="Step forward"
                    onClick={() => {
                      if (uploadedReplay) {
                        setReplayPlaying(false);
                        setReplayTurnIdx(Math.min(latestTurn, displayTurn + 1));
                      } else if (isInspectingPast) {
                        const next = displayTurn + 1;
                        setScrubTurn(next >= latestTurn ? null : next);
                      } else {
                        commitLocalTurn();
                      }
                    }}
                  >
                    ▶
                  </button>
                  <button
                    className="cc-icon"
                    title="Return to live turn"
                    onClick={() => {
                      setReplayPlaying(false);
                      if (uploadedReplay) setReplayTurnIdx(latestTurn);
                      else setScrubTurn(null);
                    }}
                  >
                    ⏭
                  </button>
                </div>

                {matchCfg.mode === 'aivai' && !uploadedReplay && (
                  <div className="cc-seg" role="group" aria-label="AI speed">
                    {[
                      { label: '1x', ms: 140 },
                      { label: '4x', ms: 40 },
                    ].map(s => (
                      <button key={s.label} className={aiSpeedMs === s.ms ? 'on' : ''} onClick={() => setAiSpeedMs(s.ms)}>
                        {s.label}
                      </button>
                    ))}
                  </div>
                )}

                {fogMode === null && (
                  <button className={`cc-btn cc-btn-sm ${showHazards ? 'on' : ''}`} onClick={() => setShowHazards(s => !s)}>
                    Mines
                  </button>
                )}

                {!isRemote && !localOver && (
                  <button className="cc-btn cc-btn-sm cc-btn-primary" onClick={handleTakeOverHere}>
                    Take Over
                  </button>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Collapsible Right Drawer: Timeline, Bank Race, Events, Fleet, Guide & Logs */}
        {drawerOpen && (
          <aside className="cc-drawer" aria-label="Match analytics and fleet">
            <section className="cc-panel">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
                <h3 style={{ margin: 0 }}>Timeline</h3>
                <button className="cc-btn cc-btn-sm" onClick={() => setDrawerOpen(false)} aria-label="Close drawer">
                  ✕
                </button>
              </div>
              <div className="cc-transport">
                <div className="cc-buttons">
                  <button
                    className="cc-icon"
                    title="Jump to start"
                    onClick={() => {
                      cancelMarch();
                      setReplayPlaying(false);
                      if (uploadedReplay) setReplayTurnIdx(0);
                      else setScrubTurn(0);
                    }}
                  >
                    ⏮
                  </button>
                  <button
                    className="cc-icon"
                    title="Step back"
                    onClick={() => {
                      cancelMarch();
                      setReplayPlaying(false);
                      if (uploadedReplay) setReplayTurnIdx(Math.max(0, displayTurn - 1));
                      else setScrubTurn(Math.max(0, displayTurn - 1));
                    }}
                  >
                    ◀
                  </button>
                  <button
                    className="cc-icon"
                    title="Return to live"
                    onClick={() => {
                      setReplayPlaying(false);
                      if (uploadedReplay) setReplayTurnIdx(latestTurn);
                      else setScrubTurn(null);
                    }}
                  >
                    ⏭
                  </button>
                </div>
                <Timeline
                  replay={activeReplay}
                  pos={displayTurn}
                  onSeek={t => {
                    cancelMarch();
                    setReplayPlaying(false);
                    if (uploadedReplay) setReplayTurnIdx(t);
                    else setScrubTurn(t >= latestTurn ? null : t);
                  }}
                />
              </div>

              {!(isRemote && remoteSession && !remoteSession.snap.fullView) && (
                <div className="cc-row" style={{ marginTop: 10 }}>
                  <div className="cc-seg" role="group" aria-label="Vision perspective">
                    <button className={fogMode === null ? 'on' : ''} onClick={() => setFogMode(null)}>
                      All
                    </button>
                    {activeReplay.players.map((n, p) => (
                      <button key={p} className={fogMode === p ? 'on' : ''} onClick={() => setFogMode(p)} title={`${n} vision`}>
                        <Emblem p={p} size={11} /> p{p}
                      </button>
                    ))}
                  </div>
                  {fogMode === null && (
                    <button className={`cc-btn cc-btn-sm ${showHazards ? 'on' : ''}`} onClick={() => setShowHazards(s => !s)}>
                      Mines
                    </button>
                  )}
                </div>
              )}
            </section>

            <section className="cc-panel">
              <h3>Bank Race</h3>
              <BankChart
                replay={activeReplay}
                turn={displayTurn}
                onSeek={t => {
                  cancelMarch();
                  if (uploadedReplay) {
                    setReplayPlaying(false);
                    setReplayTurnIdx(t);
                  } else {
                    setScrubTurn(t >= latestTurn ? null : t);
                  }
                }}
              />
            </section>

            <section className="cc-panel cc-drawer-scroll">
              <div className="cc-seg" style={{ width: '100%', marginBottom: 10 }}>
                <button className={sideTab === 'events' ? 'on' : ''} onClick={() => setSideTab('events')}>
                  Turn {activeReplay.turns[displayTurn]?.t ?? 0}
                </button>
                <button className={sideTab === 'fleet' ? 'on' : ''} onClick={() => setSideTab('fleet')}>
                  Fleet ({controlledRovers.length})
                </button>
                <button className={sideTab === 'legend' ? 'on' : ''} onClick={() => setSideTab('legend')}>
                  Guide
                </button>
                {logs.length > 0 && (
                  <button className={sideTab === 'console' ? 'on' : ''} onClick={() => setSideTab('console')}>
                    Logs
                  </button>
                )}
              </div>

              {sideTab === 'events' && <EventFeed replay={activeReplay} turn={displayTurn} />}

              {sideTab === 'fleet' && (
                <div className="cc-roster">
                  {controlledRovers.length === 0 ? (
                    <p className="cc-empty">No controlled rovers visible at this turn.</p>
                  ) : (
                    controlledRovers.map(rv => {
                      const act = activeInput.acts.get(rv.id);
                      const ord = controllingSeat !== null ? standingOrders[controllingSeat]?.get(rv.id) : undefined;
                      const badge = act
                        ? act.kind === 'M' && act.dir !== undefined
                          ? `→${DIRC[act.dir]}`
                          : act.kind
                        : ord
                        ? ord.kind === 'automine'
                          ? 'AUTO'
                          : ord.kind === 'path'
                          ? 'PATH'
                          : 'WAY'
                        : 'IDLE';
                      return (
                        <button
                          key={rv.id}
                          className={`cc-roster-item ${rv.id === selectedRoverId ? 'on' : ''}`}
                          onClick={() => setSelectedRoverId(rv.id)}
                        >
                          <RoverIcon p={controllingSeat ?? 0} cls={rv.cls} size={16} />
                          <span>
                            <b>#{rv.id}</b> ({rv.x},{rv.y})
                          </span>
                          <span className="cc-dim" style={{ marginLeft: 'auto' }}>
                            HP {rv.hp} · Cargo {rv.cargo}
                          </span>
                          <span className="cc-gold mono">{badge}</span>
                        </button>
                      );
                    })
                  )}
                </div>
              )}

              {sideTab === 'legend' && <Legend />}

              {sideTab === 'console' && (
                <div className="cc-console">
                  {logs.slice(0, 20).map(l => (
                    <div key={l.id} className={l.kind === 'warn' ? 'cc-gold' : l.kind === 'combat' ? 'cc-red' : 'cc-dim'}>
                      {l.text}
                    </div>
                  ))}
                </div>
              )}
            </section>
          </aside>
        )}
      </main>

      {/* Local Hotseat Privacy Handoff Curtain */}
      {curtainFor !== null && (
        <div className="cc-curtain">
          <div className="cc-curtain-card">
            <Emblem p={curtainFor} size={32} />
            <h2 style={{ margin: '10px 0 6px' }}>Player {curtainFor + 1}&apos;s Turn</h2>
            <p className="cc-dim small" style={{ marginBottom: 18 }}>
              Fog of War is hidden for the other player. Hand controls to{' '}
              <b>{game.pl[curtainFor]?.name || `Player ${curtainFor + 1}`}</b> and click Ready.
            </p>
            <button className="cc-btn cc-btn-primary" onClick={() => setCurtainFor(null)}>
              I am P{curtainFor} — Reveal Vision
            </button>
          </div>
        </div>
      )}

      {showSetup && (
        <SetupModal
          current={matchCfg}
          initialRoomCode={initialRoomCode}
          onStartMatch={handleStartLocalMatch}
          onJoinRemote={handleJoinRemote}
          onLoadReplay={handleLoadReplay}
          onClose={() => setShowSetup(false)}
        />
      )}

      {showArenaModal && (
        <ArenaModal
          cleared={clearedArenas}
          activeId={activeArena?.id ?? null}
          onSelectScenario={handleStartArena}
          onClose={() => setShowArenaModal(false)}
        />
      )}

      {showRules && <RulesModal onClose={() => setShowRules(false)} />}
    </div>
  );
}
