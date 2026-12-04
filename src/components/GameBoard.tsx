import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReplayData } from '../engine/types.ts';
import {
  CLASS_SHORT,
  drawHoverOverlay,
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
  hoverPath?: number[];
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
  hoverPath,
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
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const overlayCanvasRef = useRef<HTMLCanvasElement>(null);
  const zoomLabelRef = useRef<HTMLButtonElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);

  const [vpSize, setVpSize] = useState<{ w: number; h: number }>({ w: 960, h: 640 });
  const [hoverCell, setHoverCell] = useState<[number, number] | null>(null);
  const [isPanning, setIsPanning] = useState(false);

  const posRef = useRef(viewTurn);
  const hoverCellRef = useRef<[number, number] | null>(null);
  const lastTipClientRef = useRef<{ cx: number; cy: number }>({ cx: 0, cy: 0 });
  const dragRef = useRef<{ active: boolean; moved: boolean; sx: number; sy: number; px: number; py: number }>({
    active: false,
    moved: false,
    sx: 0,
    sy: 0,
    px: 0,
    py: 0,
  });
  const camRef = useRef<{
    x: number;
    y: number;
    z: number;
    tx: number;
    ty: number;
    tz: number;
    raf: number;
    lastTs: number;
    mapKey: string;
    prevVpW: number;
    prevVpH: number;
  }>({
    x: 0,
    y: 0,
    z: 1,
    tx: 0,
    ty: 0,
    tz: 1,
    raf: 0,
    lastTs: 0,
    mapKey: '',
    prevVpW: 0,
    prevVpH: 0,
  });

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const syncVp = (w: number, h: number) => {
      if (w <= 0 || h <= 0) return;
      const rw = Math.round(w);
      const rh = Math.round(h);
      setVpSize(prev => (prev.w === rw && prev.h === rh ? prev : { w: rw, h: rh }));
    };
    syncVp(el.clientWidth || 960, el.clientHeight || 640);
    const ro = new ResizeObserver(([e]) => syncVp(e.contentRect.width, e.contentRect.height));
    ro.observe(el);
    const onWinResize = () => syncVp(el.clientWidth || 960, el.clientHeight || 640);
    window.addEventListener('resize', onWinResize);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', onWinResize);
    };
  }, []);

  const fitCs = useMemo(() => {
    const usableW = Math.max(200, vpSize.w - 28);
    const usableH = Math.max(200, vpSize.h - 84);
    return Math.max(12, Math.min(44, Math.floor(usableW / W), Math.floor(usableH / H)));
  }, [vpSize.w, vpSize.h, W, H]);

  // Fixed high-DPI backing tile size per map dimension so zoom/pan/resize never re-bakes terrain/sprites
  const backingCs = W <= 22 && H <= 22 ? 40 : W <= 34 && H <= 34 ? 34 : 28;
  const baseW = W * fitCs;
  const baseH = H * fitCs;

  const applyTransformDOM = useCallback(() => {
    const c = camRef.current;
    const st = stageRef.current;
    if (st) {
      st.style.transform = `translate3d(${c.x.toFixed(2)}px, ${c.y.toFixed(2)}px, 0) scale(${c.z.toFixed(4)})`;
    }
    if (zoomLabelRef.current) {
      zoomLabelRef.current.textContent = `${Math.round(c.z * 100)}%`;
    }
  }, []);

  const clampTarget = useCallback(
    (tx: number, ty: number, z: number) => {
      const sw = baseW * z;
      const sh = baseH * z;
      const margin = Math.min(120, Math.round(Math.min(sw, sh) * 0.45));
      return {
        tx: Math.max(margin - sw, Math.min(vpSize.w - margin, tx)),
        ty: Math.max(margin - sh, Math.min(vpSize.h - margin - 54, ty)),
      };
    },
    [baseW, baseH, vpSize.w, vpSize.h]
  );

  const kickCameraAnim = useCallback(() => {
    const c = camRef.current;
    if (c.raf) return;
    c.lastTs = performance.now();
    const step = (now: number) => {
      const dt = Math.max(0.001, Math.min(0.05, (now - c.lastTs) / 1000));
      c.lastTs = now;
      const k = 1 - Math.exp(-dt * 24);
      c.x += (c.tx - c.x) * k;
      c.y += (c.ty - c.y) * k;
      c.z += (c.tz - c.z) * k;
      if (Math.abs(c.tx - c.x) < 0.25 && Math.abs(c.ty - c.y) < 0.25 && Math.abs(c.tz - c.z) < 0.0008) {
        c.x = c.tx;
        c.y = c.ty;
        c.z = c.tz;
        applyTransformDOM();
        c.raf = 0;
        return;
      }
      applyTransformDOM();
      c.raf = requestAnimationFrame(step);
    };
    c.raf = requestAnimationFrame(step);
  }, [applyTransformDOM]);

  useEffect(() => {
    return () => {
      if (camRef.current.raf) {
        cancelAnimationFrame(camRef.current.raf);
        camRef.current.raf = 0;
      }
    };
  }, []);

  const resetCamera = useCallback(
    (instant = false) => {
      const c = camRef.current;
      const tx = Math.round((vpSize.w - baseW) / 2);
      const ty = Math.round(Math.max(10, (vpSize.h - 70 - baseH) / 2));
      c.tz = 1;
      c.tx = tx;
      c.ty = ty;
      if (instant) {
        if (c.raf) {
          cancelAnimationFrame(c.raf);
          c.raf = 0;
        }
        c.x = tx;
        c.y = ty;
        c.z = 1;
        applyTransformDOM();
      } else {
        kickCameraAnim();
      }
    },
    [vpSize.w, vpSize.h, baseW, baseH, applyTransformDOM, kickCameraAnim]
  );

  // Initialize or keep camera well-centered on map size or viewport changes
  useEffect(() => {
    const key = `${W}x${H}`;
    const c = camRef.current;
    if (c.mapKey !== key) {
      c.mapKey = key;
      c.prevVpW = vpSize.w;
      c.prevVpH = vpSize.h;
      resetCamera(true);
      return;
    }
    const nearDefault =
      Math.abs(c.tz - 1) < 0.02 &&
      Math.abs(c.tx - Math.round((c.prevVpW - baseW) / 2)) < 24 &&
      Math.abs(c.ty - Math.round(Math.max(10, (c.prevVpH - 70 - baseH) / 2))) < 24;
    if (nearDefault) {
      c.prevVpW = vpSize.w;
      c.prevVpH = vpSize.h;
      resetCamera(true);
    } else {
      const dw = vpSize.w - c.prevVpW;
      const dh = vpSize.h - c.prevVpH;
      c.prevVpW = vpSize.w;
      c.prevVpH = vpSize.h;
      const clamped = clampTarget(c.tx + dw / 2, c.ty + dh / 2, c.tz);
      c.tx = clamped.tx;
      c.ty = clamped.ty;
      c.x = c.tx;
      c.y = c.ty;
      applyTransformDOM();
    }
  }, [W, H, vpSize.w, vpSize.h, baseW, baseH, resetCamera, clampTarget, applyTransformDOM]);

  const zoomToAt = useCallback(
    (nextZRaw: number, vpLocalX: number, vpLocalY: number) => {
      const c = camRef.current;
      const nextZ = Math.max(0.45, Math.min(3.6, nextZRaw));
      const worldX = (vpLocalX - c.tx) / c.tz;
      const worldY = (vpLocalY - c.ty) / c.tz;
      const rawTx = vpLocalX - worldX * nextZ;
      const rawTy = vpLocalY - worldY * nextZ;
      const clamped = clampTarget(rawTx, rawTy, nextZ);
      c.tz = nextZ;
      c.tx = clamped.tx;
      c.ty = clamped.ty;
      kickCameraAnim();
    },
    [clampTarget, kickCameraAnim]
  );

  // Non-passive wheel listener on viewport for zero-jank smooth wheel & pinch zoom toward cursor
  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = vp.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      let dy = e.deltaY;
      if (e.deltaMode === 1) dy *= 28;
      else if (e.deltaMode === 2) dy *= 300;
      const speed = e.ctrlKey ? 0.0085 : 0.0018;
      const factor = Math.exp(-dy * speed);
      zoomToAt(camRef.current.tz * factor, mx, my);
    };
    vp.addEventListener('wheel', onWheel, { passive: false });
    return () => vp.removeEventListener('wheel', onWheel);
  }, [zoomToAt]);

  const drawAt = useCallback(
    (pos: number) => {
      const cv = canvasRef.current;
      if (!cv) return;
      const dpr = window.devicePixelRatio || 1;
      const pw = Math.round(W * backingCs * dpr);
      const ph = Math.round(H * backingCs * dpr);
      if (cv.width !== pw || cv.height !== ph) {
        cv.width = pw;
        cv.height = ph;
      }
      const ctx = cv.getContext('2d')!;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      renderer.draw(ctx, pos, backingCs, dpr, {
        fog,
        showHazards,
        tactical,
      });
    },
    [renderer, W, H, backingCs, fog, showHazards, tactical]
  );

  // Lightweight transparent overlay canvas: redraws ONLY hover tile ring + BFS path preview (< 0.1ms)
  const resolvedHoverPath = hoverPath ?? tactical?.hoverPath;
  useEffect(() => {
    const ov = overlayCanvasRef.current;
    if (!ov) return;
    const dpr = window.devicePixelRatio || 1;
    const pw = Math.round(W * backingCs * dpr);
    const ph = Math.round(H * backingCs * dpr);
    if (ov.width !== pw || ov.height !== ph) {
      ov.width = pw;
      ov.height = ph;
    }
    const ctx = ov.getContext('2d')!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    drawHoverOverlay(ctx, W, H, backingCs, hoverCell, resolvedHoverPath);
  }, [W, H, backingCs, hoverCell, resolvedHoverPath]);

  const lastAnimKeyRef = useRef(animateTransitionKey);
  useEffect(() => {
    const clampedTarget = Math.max(0, Math.min(last, viewTurn));
    if (animateTransitionKey !== lastAnimKeyRef.current && clampedTarget >= 1 && Number.isInteger(clampedTarget)) {
      lastAnimKeyRef.current = animateTransitionKey;
      const startPos = Math.max(0, clampedTarget - 1);
      posRef.current = startPos;
      let raf = 0;
      const t0 = performance.now();
      const durationMs = 175;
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

  const updateTooltipDOM = useCallback((clientX: number, clientY: number) => {
    lastTipClientRef.current = { cx: clientX, cy: clientY };
    const vp = viewportRef.current;
    const tip = tipRef.current;
    if (!vp || !tip) return;
    const b = vp.getBoundingClientRect();
    const px = clientX - b.left;
    const py = clientY - b.top;
    const left = px > b.width - 250 ? Math.max(10, px - 215) : px + 16;
    const top = py > b.height - 170 ? Math.max(10, py - 95) : py + 16;
    tip.style.transform = `translate3d(${Math.round(left)}px, ${Math.round(top)}px, 0)`;
  }, []);

  useEffect(() => {
    if (hoverCell) {
      updateTooltipDOM(lastTipClientRef.current.cx, lastTipClientRef.current.cy);
    }
  }, [hoverCell, updateTooltipDOM]);

  const toGrid = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const b = e.currentTarget.getBoundingClientRect();
    const x = Math.floor(((e.clientX - b.left) / b.width) * W);
    const y = Math.floor(((e.clientY - b.top) / b.height) * H);
    if (x < 0 || y < 0 || x >= W || y >= H) return null;
    return [x, y] as [number, number];
  };

  // Window-level drag tracking so fast dragging never sticks if pointer leaves the board edge
  useEffect(() => {
    const onWinMove = (e: MouseEvent) => {
      if (!dragRef.current.active) return;
      const dx = e.clientX - dragRef.current.sx;
      const dy = e.clientY - dragRef.current.sy;
      if (!dragRef.current.moved && (Math.abs(dx) > 4 || Math.abs(dy) > 4)) {
        dragRef.current.moved = true;
        setIsPanning(true);
        if (hoverCellRef.current) {
          hoverCellRef.current = null;
          setHoverCell(null);
          onHoverCell?.(null);
        }
      }
      if (dragRef.current.moved) {
        const c = camRef.current;
        if (c.raf) {
          cancelAnimationFrame(c.raf);
          c.raf = 0;
        }
        const clamped = clampTarget(dragRef.current.px + dx, dragRef.current.py + dy, c.tz);
        c.tx = clamped.tx;
        c.ty = clamped.ty;
        c.x = clamped.tx;
        c.y = clamped.ty;
        c.z = c.tz;
        applyTransformDOM();
      }
    };
    const onWinUp = () => {
      if (!dragRef.current.active) return;
      dragRef.current.active = false;
      setIsPanning(false);
    };
    window.addEventListener('mousemove', onWinMove);
    window.addEventListener('mouseup', onWinUp);
    return () => {
      window.removeEventListener('mousemove', onWinMove);
      window.removeEventListener('mouseup', onWinUp);
    };
  }, [clampTarget, applyTransformDOM, onHoverCell]);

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

  return (
    <div className="cc-board-shell">
      <div
        ref={viewportRef}
        className={`cc-board-viewport ${isPanning ? 'panning' : ''}`}
        onMouseDown={e => {
          if (e.button === 0 || e.button === 1) {
            const c = camRef.current;
            dragRef.current = {
              active: true,
              moved: false,
              sx: e.clientX,
              sy: e.clientY,
              px: c.x,
              py: c.y,
            };
          }
        }}
        onDoubleClick={e => {
          if (e.target === viewportRef.current) {
            resetCamera(false);
          }
        }}
      >
        <div
          ref={stageRef}
          className="cc-board-stage"
          style={{ width: baseW, height: baseH }}
        >
          <div className="cc-board-frame" style={{ width: baseW, height: baseH }}>
            <canvas
              ref={canvasRef}
              style={{ width: baseW, height: baseH }}
              onMouseMove={e => {
                if (dragRef.current.moved) return;
                updateTooltipDOM(e.clientX, e.clientY);
                const g = toGrid(e);
                const prev = hoverCellRef.current;
                const same = (!g && !prev) || (Boolean(g && prev) && g![0] === prev![0] && g![1] === prev![1]);
                if (!same) {
                  hoverCellRef.current = g;
                  setHoverCell(g);
                  onHoverCell?.(g);
                }
              }}
              onMouseLeave={() => {
                if (hoverCellRef.current) {
                  hoverCellRef.current = null;
                  setHoverCell(null);
                  onHoverCell?.(null);
                }
              }}
              onClick={e => {
                if (dragRef.current.moved) {
                  dragRef.current.moved = false;
                  return;
                }
                const g = toGrid(e);
                if (g) onTileClick(g[0], g[1]);
              }}
              onContextMenu={e => {
                e.preventDefault();
                if (dragRef.current.moved) {
                  dragRef.current.moved = false;
                  return;
                }
                const g = toGrid(e);
                if (g) onTileRightClick(g[0], g[1]);
              }}
              aria-label={`Code Conquest arena, turn ${T.t}`}
            />
            <canvas ref={overlayCanvasRef} className="cc-board-overlay" style={{ width: baseW, height: baseH }} />
          </div>
        </div>

        {hoverCell && !isPanning && (
          <TileTooltip
            tipRef={tipRef}
            replay={replay}
            ix={ix}
            turn={turnInt}
            fog={fog}
            tactical={tactical}
            hoverPath={resolvedHoverPath}
            x={hoverCell[0]}
            y={hoverCell[1]}
          />
        )}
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

        <div className="cc-zoom-group" title="Scroll to zoom toward cursor · Drag map anywhere to move · Click % to re-center">
          <button
            onClick={() => zoomToAt(camRef.current.tz / 1.25, vpSize.w / 2, vpSize.h / 2)}
            aria-label="Zoom out"
          >
            −
          </button>
          <button
            ref={zoomLabelRef}
            onClick={() => resetCamera(false)}
            title="Reset zoom and center map"
          >
            100%
          </button>
          <button
            onClick={() => zoomToAt(camRef.current.tz * 1.25, vpSize.w / 2, vpSize.h / 2)}
            aria-label="Zoom in"
          >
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
  tipRef,
  replay,
  ix,
  turn,
  fog,
  tactical,
  hoverPath,
  x,
  y,
}: {
  tipRef: React.RefObject<HTMLDivElement | null>;
  replay: ReplayData;
  ix: ReplayIndex;
  turn: number;
  fog: number | null;
  tactical?: TacticalOverlay;
  hoverPath?: number[];
  x: number;
  y: number;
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

  return (
    <div ref={tipRef} className="cc-tip">
      <div className="cc-tip-head">
        ({x}, {y}) {!vis && <span className="cc-dim">{explored ? '· remembered' : `· unseen`}</span>}
      </div>
      {hoverPath && hoverPath.length >= 2 && (
        <div className="cc-gold">
          Move: <b>{hoverPath.length - 1} turns</b>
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
