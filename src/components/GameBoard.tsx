import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReplayData } from '../engine/types.ts';
import {
  CLASS_SHORT,
  PLAYER_COLORS,
  Renderer,
  ReplayIndex,
  type TacticalOverlay,
} from '../replay/officialDraw.ts';
import { Emblem } from './OfficialWidgets.tsx';

export type Perspective = 'p0' | 'p1' | 'god';

export interface ArenaOutcomeBanner {
  title: string;
  won: boolean;
  lost: boolean;
  reason?: string;
  turns: number;
  hasNext: boolean;
  onNext?: () => void;
  onExit?: () => void;
}

interface Props {
  replay: ReplayData;
  viewTurn: number;
  animateTransitionKey: number;
  fog: number | null;
  canToggleFog?: boolean;
  activeSeat?: number | null;
  onChangeFog?: (next: number | null) => void;
  showHazards: boolean;
  tactical?: TacticalOverlay;
  bannerClosed: boolean;
  arenaOutcome?: ArenaOutcomeBanner | null;
  onCloseBanner: () => void;
  onRematch?: () => void;
  onTileClick: (x: number, y: number) => void;
  onTileRightClick: (x: number, y: number) => void;
  onHoverCell?: (cell: [number, number] | null) => void;
  drawerOpen?: boolean;
  onToggleDrawer?: () => void;
  isFullscreen?: boolean;
  onToggleFullscreen?: () => void;
}

export const GameBoard: React.FC<Props> = ({
  replay,
  viewTurn,
  animateTransitionKey,
  fog,
  canToggleFog = false,
  activeSeat = 0,
  onChangeFog,
  showHazards,
  tactical,
  bannerClosed,
  arenaOutcome,
  onCloseBanner,
  onRematch,
  onTileClick,
  onTileRightClick,
  onHoverCell,
  drawerOpen = false,
  onToggleDrawer,
  isFullscreen = false,
  onToggleFullscreen,
}) => {
  const ix = useMemo(() => new ReplayIndex(replay), [replay]);
  const renderer = useMemo(() => new Renderer(ix), [ix]);
  const W = replay.width;
  const H = replay.height;
  const last = replay.turns.length - 1;
  const maxTurnDigits = String(Math.max(replay.config.max_turns ?? 300, last)).length;

  const viewportRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [fitCs, setFitCs] = useState(20);
  const [zoom, setZoom] = useState(1);
  const [hover, setHover] = useState<{ x: number; y: number; px: number; py: number } | null>(null);
  const posRef = useRef(viewTurn);
  const dragRef = useRef<{ active: boolean; moved: boolean; sx: number; sy: number; sl: number; st: number }>({
    active: false,
    moved: false,
    sx: 0,
    sy: 0,
    sl: 0,
    st: 0,
  });

  // Reset zoom to Fit when map dimensions change (e.g., entering Arena or changing map size)
  useEffect(() => {
    setZoom(1);
  }, [W, H]);

  const pendingScrollRef = useRef<{ sl: number; st: number } | null>(null);
  const [isPanning, setIsPanning] = useState(false);

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const updateSize = (availW: number, availH: number) => {
      if (availW <= 0 || availH <= 0) return;
      // Leave clean breathing room horizontally and above the bottom floating dock (74px padding)
      const usableW = Math.max(200, availW - 28);
      const usableH = Math.max(200, availH - 86);
      const next = Math.max(12, Math.min(44, Math.floor(usableW / W), Math.floor(usableH / H)));
      setFitCs(next);
    };
    updateSize(el.clientWidth || 760, el.clientHeight || 560);
    const ro = new ResizeObserver(([e]) => updateSize(e.contentRect.width, e.contentRect.height));
    ro.observe(el);
    const onWinResize = () => updateSize(el.clientWidth || 760, el.clientHeight || 560);
    window.addEventListener('resize', onWinResize);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', onWinResize);
    };
  }, [W, H]);

  const cs = Math.max(10, Math.min(54, Math.round(fitCs * zoom)));

  useLayoutEffect(() => {
    const p = pendingScrollRef.current;
    const vp = viewportRef.current;
    if (p && vp) {
      vp.scrollLeft = Math.max(0, p.sl);
      vp.scrollTop = Math.max(0, p.st);
      pendingScrollRef.current = null;
    }
  }, [cs]);

  const drawAt = useCallback(
    (pos: number) => {
      const cv = canvasRef.current;
      if (!cv) return;
      const dpr = window.devicePixelRatio || 1;
      const pw = Math.round(W * cs * dpr);
      const ph = Math.round(H * cs * dpr);
      if (cv.width !== pw || cv.height !== ph) {
        cv.width = pw;
        cv.height = ph;
      }
      const ctx = cv.getContext('2d')!;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      renderer.draw(ctx, pos, cs, dpr, {
        fog,
        showHazards,
        tactical: hover
          ? {
              ...(tactical ?? {
                selectedRoverId: null,
                activePlayer: 0,
                hoverCell: null,
                actionMode: 'auto',
                queuedTargets: [],
                standingPaths: [],
                actionableMoves: [],
              }),
              hoverCell: [hover.x, hover.y],
            }
          : tactical,
      });
    },
    [renderer, W, H, cs, fog, showHazards, tactical, hover]
  );

  const lastAnimKeyRef = useRef(animateTransitionKey);
  useEffect(() => {
    const clampedTarget = Math.max(0, Math.min(last, viewTurn));
    if (animateTransitionKey !== lastAnimKeyRef.current && clampedTarget >= 1 && Number.isInteger(clampedTarget)) {
      lastAnimKeyRef.current = animateTransitionKey;
      const startPos = Math.max(0, clampedTarget - 1);
      posRef.current = startPos;
      let raf = 0;
      const t0 = performance.now();
      const durationMs = 200;
      const step = (now: number) => {
        const u = Math.min(1, (now - t0) / durationMs);
        const cur = startPos + u;
        posRef.current = cur;
        drawAt(cur);
        if (u < 1) {
          raf = requestAnimationFrame(step);
        } else {
          posRef.current = clampedTarget;
          drawAt(clampedTarget);
        }
      };
      raf = requestAnimationFrame(step);
      return () => cancelAnimationFrame(raf);
    }
    posRef.current = clampedTarget;
    drawAt(clampedTarget);
  }, [viewTurn, last, animateTransitionKey, drawAt]);

  const toGrid = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const b = e.currentTarget.getBoundingClientRect();
    const x = Math.floor(((e.clientX - b.left) / b.width) * W);
    const y = Math.floor(((e.clientY - b.top) / b.height) * H);
    if (x < 0 || y < 0 || x >= W || y >= H) return null;
    return { x, y, px: e.clientX - b.left, py: e.clientY - b.top };
  };

  const turnInt = Math.max(0, Math.min(last, Math.floor(viewTurn)));
  const T = replay.turns[turnInt];
  const standardEnded = Boolean(
    replay.result &&
      turnInt === last &&
      (replay.result.turns_played >= replay.config.max_turns ||
        (replay.num_players >= 2 && T.alive.filter(Boolean).length <= 1) ||
        T.events.some(e => e[0] === 'elim'))
  );
  const showArenaBanner = Boolean(arenaOutcome && (arenaOutcome.won || arenaOutcome.lost) && !bannerClosed);
  const showMatchBanner = Boolean(!arenaOutcome && standardEnded && !bannerClosed && replay.result);

  const standings = useMemo(() => {
    if (!replay.result) return [];
    return [...replay.result.players].sort((a, b) => a.rank - b.rank);
  }, [replay.result]);
  const winner = replay.result?.winner ?? -1;

  const applyZoom = useCallback(
    (nextZoomRaw: number, clientX?: number, clientY?: number) => {
      const nextZoom = Math.max(0.65, Math.min(2.6, Number(nextZoomRaw.toFixed(2))));
      const nextCs = Math.max(10, Math.min(54, Math.round(fitCs * nextZoom)));
      const vp = viewportRef.current;
      if (vp && nextCs !== cs) {
        const rect = vp.getBoundingClientRect();
        const relX = (clientX ?? rect.left + rect.width / 2) - rect.left;
        const relY = (clientY ?? rect.top + rect.height / 2) - rect.top;
        const ratio = nextCs / cs;
        pendingScrollRef.current = {
          sl: (vp.scrollLeft + relX) * ratio - relX,
          st: (vp.scrollTop + relY) * ratio - relY,
        };
      }
      setZoom(nextZoom);
    },
    [fitCs, cs]
  );

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (e.ctrlKey || Math.abs(e.deltaY) >= 4) {
      e.preventDefault();
      const next = e.deltaY < 0 ? zoom * 1.12 : zoom / 1.12;
      applyZoom(next, e.clientX, e.clientY);
    }
  };

  return (
    <div className="cc-board-shell">
      <div
        ref={viewportRef}
        className="cc-board-viewport"
        style={isPanning ? { cursor: 'grabbing' } : undefined}
        onWheel={handleWheel}
        onMouseDown={e => {
          const vp = viewportRef.current;
          if (!vp) return;
          const canPan = vp.scrollWidth > vp.clientWidth + 4 || vp.scrollHeight > vp.clientHeight + 4;
          if (e.button === 1 || (e.button === 0 && (e.altKey || canPan || zoom > 1.02))) {
            dragRef.current = {
              active: true,
              moved: false,
              sx: e.clientX,
              sy: e.clientY,
              sl: vp.scrollLeft,
              st: vp.scrollTop,
            };
          }
        }}
        onMouseMove={e => {
          if (!dragRef.current.active) return;
          const vp = viewportRef.current;
          if (!vp) return;
          const dx = e.clientX - dragRef.current.sx;
          const dy = e.clientY - dragRef.current.sy;
          if (!dragRef.current.moved && (Math.abs(dx) > 5 || Math.abs(dy) > 5)) {
            dragRef.current.moved = true;
            setIsPanning(true);
          }
          if (dragRef.current.moved) {
            vp.scrollLeft = dragRef.current.sl - dx;
            vp.scrollTop = dragRef.current.st - dy;
          }
        }}
        onMouseUp={() => {
          dragRef.current.active = false;
          setIsPanning(false);
        }}
        onMouseLeave={() => {
          dragRef.current.active = false;
          setIsPanning(false);
        }}
      >
        <div className="cc-board-frame" style={{ width: W * cs, height: H * cs }}>
          <canvas
            ref={canvasRef}
            style={{ width: W * cs, height: H * cs }}
            onMouseMove={e => {
              const g = toGrid(e);
              setHover(g);
              onHoverCell?.(g ? [g.x, g.y] : null);
            }}
            onMouseLeave={() => {
              setHover(null);
              onHoverCell?.(null);
            }}
            onClick={e => {
              if (dragRef.current.moved) {
                dragRef.current.moved = false;
                return;
              }
              const g = toGrid(e);
              if (g) onTileClick(g.x, g.y);
            }}
            onContextMenu={e => {
              e.preventDefault();
              const g = toGrid(e);
              if (g) onTileRightClick(g.x, g.y);
            }}
            aria-label={`Code Conquest arena, turn ${T.t}`}
          />
          {hover && (
            <TileTooltip
              replay={replay}
              ix={ix}
              turn={turnInt}
              fog={fog}
              tactical={tactical}
              x={hover.x}
              y={hover.y}
              px={hover.px}
              py={hover.py}
              boardW={W * cs}
            />
          )}
        </div>
      </div>

      {/* Floating Turn Badge (top-left of viewport) */}
      <div className="cc-turn-badge">
        <span>TURN</span>
        <strong>{String(T.t).padStart(maxTurnDigits, '0')}</strong>
        <span>/ {replay.config.max_turns ?? last}</span>
      </div>

      {/* Floating Map Controls: Vision Switch + Zoom + Stats Drawer + Fullscreen */}
      <div className="cc-map-hud-right">
        {canToggleFog && onChangeFog && (
          <button
            className={`cc-hud-pill ${fog === null ? 'active' : ''}`}
            onClick={() => onChangeFog(fog === null ? activeSeat ?? 0 : null)}
            title="Toggle between Rover Fog of War and Full Map Visibility"
          >
            {fog === null ? (
              '👁 Full Map'
            ) : (
              <>
                <Emblem p={fog} size={11} /> Rover Vision
              </>
            )}
          </button>
        )}

        <div className="cc-zoom-group" title="Zoom map (mouse wheel zooms smoothly toward cursor)">
          <button onClick={() => applyZoom(zoom / 1.2)} aria-label="Zoom out">
            −
          </button>
          <button onClick={() => applyZoom(1)} title="Reset to fit screen">
            {Math.round(zoom * 100)}%
          </button>
          <button onClick={() => applyZoom(zoom * 1.2)} aria-label="Zoom in">
            +
          </button>
        </div>

        {onToggleDrawer && (
          <button
            className={`cc-hud-pill ${drawerOpen ? 'active' : ''}`}
            onClick={onToggleDrawer}
            title="Toggle match analytics, timeline, events & unit fleet drawer"
          >
            📊 Stats
          </button>
        )}

        {onToggleFullscreen && (
          <button
            className={`cc-hud-pill ${isFullscreen ? 'active' : ''}`}
            onClick={onToggleFullscreen}
            title={isFullscreen ? 'Exit fullscreen view (Esc)' : 'Maximize map to fullscreen'}
          >
            {isFullscreen ? '✕ Exit Fullscreen' : '⛶ Fullscreen'}
          </button>
        )}
      </div>

      {/* Training Arena Win/Lose Outcome Overlay */}
      {showArenaBanner && arenaOutcome && (
        <div className="cc-banner" role="dialog" aria-label="Mission outcome">
          <div
            className="cc-banner-card"
            style={{ ['--pc' as string]: arenaOutcome.won ? '#3ddc84' : '#ff5d6c' }}
          >
            <div className="cc-banner-kicker">{arenaOutcome.won ? 'MISSION WON' : 'MISSION LOST'}</div>
            <div className="cc-banner-name">{arenaOutcome.title}</div>
            <div className="cc-banner-sub">
              {arenaOutcome.reason || (arenaOutcome.won ? 'Objective achieved' : 'Objective not met')} · {arenaOutcome.turns} turns
            </div>
            <div className="cc-banner-actions">
              {arenaOutcome.hasNext && arenaOutcome.onNext && (
                <button className="cc-btn cc-btn-primary" onClick={arenaOutcome.onNext}>
                  Next Mission →
                </button>
              )}
              {onRematch && (
                <button className="cc-btn" onClick={onRematch}>
                  ↻ Retry
                </button>
              )}
              {arenaOutcome.onExit && (
                <button className="cc-btn" onClick={arenaOutcome.onExit}>
                  Exit Arena
                </button>
              )}
              <button className="cc-btn" onClick={onCloseBanner}>
                Inspect Board
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Standard Match Outcome Banner — clearly shows Winner & Loser */}
      {showMatchBanner && replay.result && (
        <div className="cc-banner" role="dialog" aria-label="Match result">
          <div
            className="cc-banner-card"
            style={{ ['--pc' as string]: winner >= 0 ? PLAYER_COLORS[winner] : '#aab4c8' }}
          >
            <div className="cc-banner-kicker">
              {replay.num_players === 1 ? 'SOLO COMPLETE' : winner >= 0 ? 'MATCH FINISHED' : 'DRAW'}
            </div>
            {winner >= 0 && replay.num_players > 1 && (
              <div className="cc-banner-name">
                <Emblem p={winner} size={22} /> {replay.players[winner]} Wins
              </div>
            )}
            <div className="cc-standings-list">
              {standings.map(pr => {
                const isWin = pr.index === winner;
                return (
                  <div key={pr.index} className={`cc-standing-row ${isWin ? 'win' : 'lose'}`}>
                    <span className="cc-standing-tag">{replay.num_players === 1 ? 'RESULT' : isWin ? 'WON' : 'LOST'}</span>
                    <Emblem p={pr.index} size={13} />
                    <b>{pr.name}</b>
                    <span className="cc-gold mono" style={{ marginLeft: 'auto' }}>
                      {pr.score} ore
                    </span>
                    <span className="cc-dim small">
                      · {pr.kills} kills · {pr.mined} mined{pr.eliminated ? ` · (${pr.reason})` : ''}
                    </span>
                  </div>
                );
              })}
            </div>
            <div className="cc-banner-actions">
              {onRematch && (
                <button className="cc-btn cc-btn-primary" onClick={onRematch}>
                  Rematch
                </button>
              )}
              <button className="cc-btn" onClick={onCloseBanner}>
                Inspect Board
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

function TileTooltip({
  replay,
  ix,
  turn,
  fog,
  tactical,
  x,
  y,
  px,
  py,
  boardW,
}: {
  replay: ReplayData;
  ix: ReplayIndex;
  turn: number;
  fog: number | null;
  tactical?: TacticalOverlay;
  x: number;
  y: number;
  px: number;
  py: number;
  boardW: number;
}) {
  const i = y * replay.width + x;
  const vis = fog === null || ix.visible(fog, turn)[i] === 1;
  const explored = fog === null || vis || Boolean(tactical?.exploredMask?.[i]);
  const rock = replay.rock[i] === '1';
  const ore = vis ? ix.oreAt(turn)[i] : tactical?.memoryOre?.[i] ?? 0;
  const vault = replay.vaults.slice(0, replay.num_players).findIndex(([vx, vy]) => vx === x && vy === y);
  const hazard = fog === null ? ix.hazardArmed(i, turn) : ix.knownHazard(fog, turn, i, ix.sensed(fog, turn));
  const coins = vis ? ix.coinsAt(turn)[i] : tactical?.memoryCoins?.[i] ?? 0;
  const portal = ix.portalAt.get(i);
  const showExit = portal && (fog === null || ix.portalKnown(fog, portal[0], turn));
  const rovers = vis ? replay.turns[turn].rovers.filter(r => r[2] === x && r[3] === y) : [];
  const left = px > boardW - 210 ? px - 200 : px + 14;
  const top = py > 180 ? py - 70 : py + 14;

  return (
    <div className="cc-tip" style={{ left, top }}>
      <div className="cc-tip-head">
        ({x}, {y}) {!vis && <span className="cc-dim">{explored ? '· remembered' : `· unseen`}</span>}
      </div>
      {tactical?.hoverPath && tactical.hoverPath.length >= 2 && (
        <div className="cc-gold">
          Move: <b>{tactical.hoverPath.length - 1} turns</b>
        </div>
      )}
      <div>
        {rock ? (
          'Rock (impassable)'
        ) : !explored ? (
          <span className="cc-dim">Unexplored</span>
        ) : ore > 0 ? (
          <>
            Ore <b className="cc-gold">{ore}</b>
          </>
        ) : (
          'Open ground'
        )}
        {explored && ix.oilSet.has(i) && <b className="cc-portal"> · oil (extra turn)</b>}
        {hazard && <b className="cc-red"> · MINE</b>}
      </div>
      {explored && coins > 0 && (
        <div>
          Coins <b className="cc-gold">{coins}</b>
        </div>
      )}
      {portal && (
        <div className="cc-portal">
          Portal {portal[0] + 1}
          {showExit ? (
            <>
              {' '}
              → ({portal[1] % replay.width}, {Math.floor(portal[1] / replay.width)})
            </>
          ) : (
            ' → unknown'
          )}
        </div>
      )}
      {vault >= 0 && (
        <div>
          <Emblem p={vault} size={10} /> Vault ({replay.players[vault]})
        </div>
      )}
      {rovers.map(r => (
        <div key={r[0]}>
          <Emblem p={r[1]} size={10} /> {CLASS_SHORT[r[6]]} #{r[0]} · {r[4]}/{ix.maxHp(r[1], r[6], turn)} HP ·{' '}
          {r[5]}/{ix.cargoCap(r[1], r[6], turn)} cargo
          {r[7] ? <span className="cc-portal"> · stuck</span> : null}
        </div>
      ))}
    </div>
  );
}
