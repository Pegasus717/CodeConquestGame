import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReplayData, ReplayEvent } from '../engine/types.ts';
import {
  C,
  CLASS_SHORT,
  PLAYER_COLORS,
  paintRover,
  shapePath,
  UP_NAMES,
} from '../replay/officialDraw.ts';

export function Emblem({ p, size = 14 }: { p: number; size?: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const cv = ref.current;
    if (!cv) return;
    const dpr = window.devicePixelRatio || 1;
    cv.width = cv.height = Math.ceil(size * dpr);
    const ctx = cv.getContext('2d')!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, size, size);
    shapePath(ctx, p, size / 2, size / 2, size * 0.36);
    ctx.fillStyle = PLAYER_COLORS[p] ?? '#338ced';
    ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,0.85)';
    ctx.lineWidth = 1;
    ctx.stroke();
  }, [p, size]);
  return <canvas ref={ref} className="cc-emblem" style={{ width: size, height: size }} aria-hidden />;
}

export function RoverIcon({ p, cls, size = 16 }: { p: number; cls: number; size?: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const cv = ref.current;
    if (!cv) return;
    const dpr = window.devicePixelRatio || 1;
    cv.width = cv.height = Math.ceil(size * dpr);
    const g = cv.getContext('2d')!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, size, size);
    paintRover(g, size, PLAYER_COLORS[p] ?? '#338ced', cls);
  }, [p, cls, size]);
  return <canvas ref={ref} className="cc-emblem" style={{ width: size, height: size }} aria-hidden />;
}

export interface ScoreboardStatusTag {
  label: string;
  tone?: 'ok' | 'wait' | 'warn';
}

export function Scoreboard({
  replay,
  turn,
  ended,
  activeSeat = null,
  statusTags = [],
}: {
  replay: ReplayData;
  turn: number;
  ended: boolean;
  activeSeat?: number | null;
  statusTags?: (ScoreboardStatusTag | null)[];
}) {
  const safeTurn = Math.max(0, Math.min(replay.turns.length - 1, turn));
  const T = replay.turns[safeTurn];
  const P = replay.turns[Math.max(0, safeTurn - 1)];
  const res = replay.result?.players ?? [];
  const maxLvl = replay.config.max_level ?? 3;
  const alive = replay.players.map((_, p) => Boolean(T.alive[p]));
  const aliveBanks = T.banks.filter((_, p) => alive[p]);
  const lead = aliveBanks.length > 0 ? Math.max(...aliveBanks) : 0;

  return (
    <div className={`cc-score cc-score-${replay.num_players}`}>
      {replay.players.map((name, p) => {
        const rovers = T.rovers.filter(r => r[1] === p);
        const cargo = rovers.reduce((s, r) => s + r[5], 0);
        const delta = T.banks[p] - P.banks[p];
        const leading = alive[p] && T.banks[p] === lead && replay.num_players > 1;
        const tag = statusTags[p];
        const isActive = activeSeat === p;
        return (
          <div
            key={p}
            className={`cc-player ${alive[p] ? '' : 'dead'} ${leading ? 'cc-lead' : ''} ${isActive ? 'cc-active-seat' : ''}`}
            style={{ ['--pc' as string]: PLAYER_COLORS[p] ?? '#338ced' }}
          >
            <div className="cc-player-top">
              <span className="cc-player-badge">
                <Emblem p={p} size={16} />
              </span>
              <div className="cc-player-name">
                <strong title={name}>{name}</strong>
                <span>
                  p{p}
                  {ended && res[p] ? ` · #${res[p].rank}` : ''}
                  {leading && !ended ? ' · leading' : ''}
                  {isActive ? ' · you' : ''}
                </span>
              </div>
              {tag && (
                <span className={`cc-seat-pill cc-seat-${tag.tone || 'wait'}`}>
                  {tag.label}
                </span>
              )}
              <div className="cc-player-bank">
                <strong>{T.banks[p].toLocaleString()}</strong>
                {delta !== 0 && safeTurn > 0 && (
                  <span className={delta > 0 ? 'up' : 'down'}>
                    {delta > 0 ? '+' : ''}
                    {delta}
                  </span>
                )}
              </div>
            </div>
            <div className="cc-player-stats">
              <span
                title={CLASS_SHORT.map((n, k) => `${n}: ${rovers.filter(r => r[6] === k).length}`).join(' · ')}
              >
                <b>{rovers.length}</b> rovers
                <span className="cc-mix">
                  {CLASS_SHORT.map((_, k) => {
                    const c = rovers.filter(r => r[6] === k).length;
                    return c ? (
                      <span key={k}>
                        <RoverIcon p={p} cls={k} size={14} />
                        {c}
                      </span>
                    ) : null;
                  })}
                </span>
              </span>
              <span title="Ore carried by rovers, not yet deposited">
                <b>{cargo}</b> in cargo
              </span>
              <span className="cc-pips" title="Upgrade levels">
                {UP_NAMES.map((u, i) => (
                  <span key={u} className="cc-pip" title={`${u} ${T.levels[p][i]}/${maxLvl}`}>
                    {u[0]}
                    <i>
                      {Array.from({ length: maxLvl }, (_, k) => (
                        <b key={k} className={k < T.levels[p][i] ? 'on' : ''} />
                      ))}
                    </i>
                  </span>
                ))}
              </span>
            </div>
            {!alive[p] && <div className="cc-dead-tag" title={res[p]?.reason}>ELIMINATED</div>}
          </div>
        );
      })}
    </div>
  );
}

export function BankChart({
  replay,
  turn,
  onSeek,
}: {
  replay: ReplayData;
  turn: number;
  onSeek?: (t: number) => void;
}) {
  const [hoverT, setHoverT] = useState<number | null>(null);
  const n = Math.max(1, replay.turns.length);
  const maxTurnAxis = Math.max(n - 1, replay.config.max_turns ?? 300, 1);
  const VW = 300;
  const VH = 128;
  const PAD = { l: 34, r: 8, t: 8, b: 16 };
  const max = useMemo(() => Math.max(100, ...replay.turns.flatMap(t => t.banks)), [replay]);
  const nice = useMemo(() => {
    const m = Math.pow(10, Math.floor(Math.log10(max)));
    return Math.ceil(max / m) * m;
  }, [max]);
  const denom = Math.max(1, n > 10 ? n - 1 : maxTurnAxis);
  const x = useCallback((t: number) => PAD.l + (t / denom) * (VW - PAD.l - PAD.r), [denom]);
  const y = useCallback((v: number) => VH - PAD.b - (v / nice) * (VH - PAD.t - PAD.b), [nice]);

  const paths = useMemo(
    () =>
      replay.players.map((_, p) => {
        const step = Math.max(1, Math.floor(n / 300));
        let d = '';
        for (let t = 0; t < n; t += step) {
          d += `${t ? 'L' : 'M'}${x(t).toFixed(1)},${y(replay.turns[t].banks[p]).toFixed(1)}`;
        }
        d += `L${x(n - 1).toFixed(1)},${y(replay.turns[n - 1].banks[p]).toFixed(1)}`;
        return d;
      }),
    [replay, n, x, y]
  );

  const tAt = (e: React.MouseEvent<SVGSVGElement>) => {
    const b = e.currentTarget.getBoundingClientRect();
    const vx = ((e.clientX - b.left) / b.width) * VW;
    return Math.max(0, Math.min(n - 1, Math.round(((vx - PAD.l) / (VW - PAD.l - PAD.r)) * denom)));
  };
  const safeTurn = Math.max(0, Math.min(n - 1, turn));
  const ht = Math.max(0, Math.min(n - 1, hoverT ?? safeTurn));

  return (
    <div>
      <div className="cc-chart-legend">
        {replay.players.map((name, p) => (
          <span key={p}>
            <Emblem p={p} size={11} /> {name} <b>{replay.turns[ht]?.banks[p] ?? 0}</b>
          </span>
        ))}
        <span className="cc-chart-t">T{ht}</span>
      </div>
      <svg
        viewBox={`0 0 ${VW} ${VH}`}
        className="cc-chart"
        role="img"
        aria-label="Bank per player over time"
        onMouseMove={e => setHoverT(tAt(e))}
        onMouseLeave={() => setHoverT(null)}
        onClick={e => onSeek?.(tAt(e))}
      >
        {[0, 0.5, 1].map(q => (
          <g key={q}>
            <line
              x1={PAD.l}
              x2={VW - PAD.r}
              y1={y(nice * q)}
              y2={y(nice * q)}
              stroke="rgba(255,255,255,0.08)"
              strokeWidth={0.6}
            />
            <text x={PAD.l - 4} y={y(nice * q)} fontSize={8} fill="#8a96b0" textAnchor="end" dominantBaseline="middle">
              {Math.round(nice * q)}
            </text>
          </g>
        ))}
        <text x={PAD.l} y={VH - 3} fontSize={8} fill="#8a96b0">
          0
        </text>
        <text x={VW - PAD.r} y={VH - 3} fontSize={8} fill="#8a96b0" textAnchor="end">
          {denom}
        </text>
        {paths.map((d, p) => (
          <path key={p} d={d} fill="none" stroke={PLAYER_COLORS[p]} strokeWidth={2} strokeLinejoin="round" />
        ))}
        <line x1={x(safeTurn)} x2={x(safeTurn)} y1={PAD.t} y2={VH - PAD.b} stroke="#fff" strokeWidth={1} />
        {replay.players.map((_, p) => (
          <circle
            key={p}
            cx={x(ht)}
            cy={y(replay.turns[ht]?.banks[p] ?? 0)}
            r={3}
            fill={PLAYER_COLORS[p]}
            stroke="#0e121b"
            strokeWidth={1.5}
          />
        ))}
        {hoverT !== null && (
          <line
            x1={x(hoverT)}
            x2={x(hoverT)}
            y1={PAD.t}
            y2={VH - PAD.b}
            stroke="#fff"
            strokeWidth={0.6}
            strokeDasharray="2 2"
          />
        )}
      </svg>
    </div>
  );
}

const ICON: Record<ReplayEvent[0], string> = {
  atk: '⚔',
  die: '✸',
  haz: '⚠',
  turret: '⌖',
  dep: '◆',
  raid: '☠',
  spawn: '✚',
  up: '▲',
  elim: '✖',
  warp: '◎',
  pick: '¤',
  scan: '◌',
  xfer: '⇄',
};

export function EventFeed({ replay, turn }: { replay: ReplayData; turn: number }) {
  const safeTurn = Math.max(0, Math.min(replay.turns.length - 1, turn));
  const T = replay.turns[safeTurn];
  const owners = useMemo(() => {
    const m = new Map<number, number>();
    for (const r of (safeTurn > 0 ? replay.turns[safeTurn - 1].rovers : []).concat(T.rovers)) {
      m.set(r[0], r[1]);
    }
    return m;
  }, [replay, safeTurn, T]);

  const Tag = ({ p }: { p: number | undefined }) =>
    p === undefined ? (
      <span className="cc-tag">?</span>
    ) : (
      <span className="cc-tag" style={{ color: PLAYER_COLORS[p] }}>
        <Emblem p={p} size={9} />
        {replay.players[p]}
      </span>
    );
  const R = ({ id }: { id: number }) => (
    <>
      <Tag p={owners.get(id)} /> <span className="cc-id">#{id}</span>
    </>
  );

  const line = (e: ReplayEvent) => {
    switch (e[0]) {
      case 'atk':
        return (
          <>
            <R id={e[1]} /> hit <R id={e[2]} />
          </>
        );
      case 'die':
        return (
          <>
            <R id={e[1]} /> destroyed <span className="cc-dim">({e[2]})</span>
          </>
        );
      case 'haz':
        return (
          <>
            <R id={e[1]} /> hit a hazard <span className="cc-dim">({e[2]},{e[3]})</span>
          </>
        );
      case 'turret':
        return (
          <>
            <Tag p={e[1]} /> turret shot <R id={e[2]} />
          </>
        );
      case 'dep':
        return (
          <>
            <R id={e[1]} /> deposited <b className="cc-gold">{e[2]}</b>
          </>
        );
      case 'raid':
        return (
          <>
            <R id={e[1]} /> raided <b className="cc-red">{e[3]}</b> from <Tag p={e[2]} />
          </>
        );
      case 'spawn':
        return (
          <>
            <Tag p={e[2]} /> built a {(e[3] ?? 'STANDARD').toLowerCase()} <span className="cc-id">#{e[1]}</span>
          </>
        );
      case 'warp':
        return (
          <>
            <R id={e[1]} /> took a portal{' '}
            <span className="cc-dim">
              → ({e[3] % replay.width},{Math.floor(e[3] / replay.width)})
            </span>
          </>
        );
      case 'pick':
        return (
          <>
            <R id={e[1]} /> picked up <b className="cc-gold">{e[2]}</b> coins
          </>
        );
      case 'scan':
        return (
          <>
            <R id={e[1]} /> scanned for mines
          </>
        );
      case 'xfer':
        return (
          <>
            <R id={e[1]} /> gave <b className="cc-gold">{e[3]}</b> to <span className="cc-id">#{e[2]}</span>
          </>
        );
      case 'up':
        return (
          <>
            <Tag p={e[1]} /> upgraded <b>{e[2]}</b> → {e[3]}
          </>
        );
      case 'elim':
        return (
          <>
            <Tag p={e[1]} /> <b className="cc-red">eliminated</b> <span className="cc-dim">{e[2]}</span>
          </>
        );
    }
  };

  const sum = { atk: 0, die: 0, dep: 0, spawn: 0 };
  for (const e of T.events) {
    if (e[0] === 'atk') sum.atk++;
    else if (e[0] === 'die') sum.die++;
    else if (e[0] === 'dep') sum.dep += e[2];
    else if (e[0] === 'spawn') sum.spawn++;
  }

  return (
    <>
      <div className="cc-sum">
        <span className={sum.atk ? 'hot' : ''}>⚔ {sum.atk}</span>
        <span className={sum.die ? 'hot' : ''}>✸ {sum.die}</span>
        <span>◆ {sum.dep}</span>
        <span>✚ {sum.spawn}</span>
      </div>
      {T.events.length === 0 ? (
        <p className="cc-empty">Quiet turn.</p>
      ) : (
        <ul className="cc-feed">
          {T.events.map((e, i) => (
            <li key={i} className={`ev-${e[0]}`}>
              <i>{ICON[e[0]]}</i>
              <span>{line(e)}</span>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

export function Timeline({ replay, pos, onSeek }: { replay: ReplayData; pos: number; onSeek: (t: number) => void }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [hoverT, setHoverT] = useState<number | null>(null);
  const [width, setWidth] = useState(400);
  const n = replay.turns.length;

  const activity = useMemo(
    () =>
      replay.turns.map(t => {
        let hits = 0;
        let deaths = 0;
        let dep = 0;
        for (const e of t.events) {
          if (e[0] === 'atk') hits++;
          else if (e[0] === 'die') deaths++;
          else if (e[0] === 'dep') dep += e[2];
        }
        return { hits, deaths, dep, score: hits + deaths * 3 };
      }),
    [replay]
  );

  const elims = useMemo(
    () =>
      replay.turns.flatMap((t, i) =>
        t.events.filter(e => e[0] === 'elim').map(e => ({ t: i, p: e[1] as number }))
      ),
    [replay]
  );

  useEffect(() => {
    const el = ref.current?.parentElement;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setWidth(Math.max(120, Math.floor(e.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const cv = ref.current;
    if (!cv) return;
    const dpr = window.devicePixelRatio || 1;
    const Hh = 36;
    cv.width = width * dpr;
    cv.height = Hh * dpr;
    const g = cv.getContext('2d')!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, width, Hh);
    const x = (t: number) => (t / Math.max(1, n - 1)) * width;
    g.fillStyle = 'rgba(255,255,255,0.05)';
    g.fillRect(0, 10, width, 20);
    const max = Math.max(1, ...activity.map(a => a.score));
    const bw = Math.max(1, width / n);
    activity.forEach((a, t) => {
      if (!a.score) return;
      const h = 4 + (a.score / max) * 16;
      g.fillStyle = a.deaths ? 'rgba(255,90,70,0.85)' : 'rgba(255,150,80,0.55)';
      g.fillRect(x(t) - bw / 2, 30 - h, Math.max(1, bw - 0.5), h);
    });
    g.fillStyle = 'rgba(51,140,237,0.22)';
    g.fillRect(0, 10, x(pos), 20);
    for (const el of elims) {
      g.fillStyle = PLAYER_COLORS[el.p];
      g.beginPath();
      g.moveTo(x(el.t), 9);
      g.lineTo(x(el.t) - 4, 2);
      g.lineTo(x(el.t) + 4, 2);
      g.closePath();
      g.fill();
    }
    g.fillStyle = '#fff';
    g.fillRect(x(pos) - 1, 6, 2, 26);
    g.beginPath();
    g.arc(x(pos), 7, 4, 0, Math.PI * 2);
    g.fill();
    if (hoverT !== null) {
      g.fillStyle = 'rgba(255,255,255,0.4)';
      g.fillRect(x(hoverT) - 0.5, 10, 1, 20);
    }
  }, [width, pos, hoverT, activity, elims, n]);

  const tAt = (e: React.PointerEvent) => {
    const b = (e.currentTarget as HTMLElement).getBoundingClientRect();
    return Math.max(0, Math.min(n - 1, Math.round(((e.clientX - b.left) / b.width) * (n - 1))));
  };
  const a = hoverT !== null ? activity[hoverT] : null;
  return (
    <div className="cc-timeline">
      <canvas
        ref={ref}
        style={{ width, height: 36 }}
        role="slider"
        aria-label="Turn"
        aria-valuemin={0}
        aria-valuemax={n - 1}
        aria-valuenow={pos}
        onPointerDown={e => {
          (e.target as HTMLElement).setPointerCapture(e.pointerId);
          onSeek(tAt(e));
        }}
        onPointerMove={e => {
          setHoverT(tAt(e));
          if (e.buttons & 1) onSeek(tAt(e));
        }}
        onPointerLeave={() => setHoverT(null)}
      />
      {hoverT !== null && a && (
        <div
          className="cc-timeline-tip"
          style={{ left: Math.min(width - 150, Math.max(0, (hoverT / Math.max(1, n - 1)) * width - 60)) }}
        >
          <strong>T{hoverT}</strong> · {a.hits} hits · {a.deaths} destroyed · +{a.dep} deposited
        </div>
      )}
    </div>
  );
}

export function Legend() {
  return (
    <div className="cc-legend">
      <h3>Rovers</h3>
      <div>
        <RoverIcon p={0} cls={0} size={20} />{' '}
        <span>
          <b>Standard</b> · balanced, full-strength attack
        </span>
      </div>
      <div>
        <RoverIcon p={0} cls={1} size={20} />{' '}
        <span>
          <b>Miner</b> · mines twice as fast, fragile
        </span>
      </div>
      <div>
        <RoverIcon p={0} cls={2} size={20} />{' '}
        <span>
          <b>Carrier</b> · huge cargo, can&apos;t mine
        </span>
      </div>
      <div>
        <RoverIcon p={0} cls={3} size={20} />{' '}
        <span>
          <b>Scout</b> · cheap, sees far, senses mines
        </span>
      </div>
      <h3 className="cc-legend-gap">Map</h3>
      <div>
        <i className="sw" style={{ background: C.rockTop, borderRadius: 3 }} /> Rock (impassable)
      </div>
      <div>
        <i className="sw" style={{ background: C.ore }} /> Ore crystals: bigger = richer
      </div>
      <div>
        <i className="sw sw-oil" /> Oil: costs an extra turn to leave
      </div>
      <div>
        <i className="sw sw-portal">1</i> Portal: same number = linked pair
      </div>
      <div>
        <i className="sw" style={{ background: C.coin }} /> Dropped coins: walk over to collect
      </div>
      <div>
        <i className="sw sw-haz">!</i> Concealed mine (spectators / sensed / scanned)
      </div>
      <div>
        <i className="sw" style={{ background: PLAYER_COLORS[0], borderRadius: 3 }} /> Vault · dashed = turret range
      </div>
    </div>
  );
}
