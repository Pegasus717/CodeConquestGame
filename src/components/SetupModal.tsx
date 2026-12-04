import React, { useEffect, useState } from 'react';
import { BUILTIN_BOTS, type BuiltinBotId } from '../bots/builtinBots.ts';
import {
  checkBridgeHealth,
  fetchUploadedBots,
  registerLocalBotDir,
  uploadNativeBotFile,
  type BridgeHealth,
  type UploadedBotInfo,
} from '../bots/bridgeBot.ts';
import { JS_BOT_TEMPLATE } from '../bots/workerBot.ts';
import mapsJson from '../data/maps.json';
import type { MapPreset, ReplayData } from '../engine/types.ts';
import { createRemoteRoom, joinRemoteRoom, type RoomAuthResponse } from '../multiplayer/roomClient.ts';
import { PLAYER_COLORS } from '../replay/officialDraw.ts';
import { Emblem } from './OfficialWidgets.tsx';

export type MatchMode = 'hvai' | 'solo' | 'remote' | 'hvh' | 'aivai';

export type SeatSpec =
  | { kind: 'human'; label: string }
  | { kind: 'builtin'; botId: BuiltinBotId; label: string }
  | { kind: 'js'; code: string; label: string }
  | { kind: 'native'; nativeBotId: string; label: string };

export interface MatchConfig {
  mode: MatchMode;
  p0: SeatSpec;
  p1: SeatSpec;
  width: number;
  height: number;
  seed: number;
  maxTurns: number;
  mapLabel: string;
  hotseatPrivacy: boolean;
  enforceTurnTimer: boolean;
}

interface Props {
  current: MatchConfig;
  initialRoomCode?: string;
  onStartMatch: (cfg: MatchConfig) => void;
  onJoinRemote: (auth: RoomAuthResponse, cfgMeta: { mapLabel: string }) => void;
  onLoadReplay: (replay: ReplayData) => void;
  onClose: () => void;
}

interface JsBotEntry {
  id: string;
  name: string;
  code: string;
}

const MAPS: MapPreset[] = mapsJson.maps;

function specToChoice(spec: SeatSpec, fallback: string): string {
  if (spec.kind === 'builtin') return `builtin:${spec.botId}`;
  if (spec.kind === 'native') return `native:${spec.nativeBotId}`;
  if (spec.kind === 'js') return 'js:custom-js';
  return fallback;
}

export const SetupModal: React.FC<Props> = ({
  current,
  initialRoomCode = '',
  onStartMatch,
  onJoinRemote,
  onLoadReplay,
  onClose,
}) => {
  const [mode, setMode] = useState<MatchMode>(initialRoomCode ? 'remote' : current.mode);
  const [selectedMapId, setSelectedMapId] = useState<string>('m01');
  const [useCustomMap, setUseCustomMap] = useState(false);
  const [width, setWidth] = useState(current.width);
  const [height, setHeight] = useState(current.height);
  const [seed, setSeed] = useState(current.seed);
  const [maxTurns, setMaxTurns] = useState(current.maxTurns);
  const [hotseatPrivacy, setHotseatPrivacy] = useState(current.hotseatPrivacy);
  const [enforceTurnTimer, setEnforceTurnTimer] = useState(current.enforceTurnTimer);

  // Remote 2P controls
  const [remoteAction, setRemoteAction] = useState<'create' | 'join'>(initialRoomCode ? 'join' : 'create');
  const [remoteName, setRemoteName] = useState(initialRoomCode ? 'Player 2' : 'Player 1');
  const [joinCode, setJoinCode] = useState(initialRoomCode);
  const [joinSpectator, setJoinSpectator] = useState(false);
  const [remoteTurnTimerSec, setRemoteTurnTimerSec] = useState<number>(0);
  const [remoteBusy, setRemoteBusy] = useState(false);

  // Shared Bot Roster (Uploaded Native + Custom JS + Built-ins)
  const [uploadedNative, setUploadedNative] = useState<UploadedBotInfo[]>(() => {
    const initial: UploadedBotInfo[] = [];
    for (const s of [current.p0, current.p1]) {
      if (s.kind === 'native' && !initial.some(x => x.id === s.nativeBotId)) {
        initial.push({ id: s.nativeBotId, name: s.label, cmd: '' });
      }
    }
    return initial;
  });

  const [jsBots, setJsBots] = useState<JsBotEntry[]>(() => {
    const activeJs = current.p1.kind === 'js' ? current.p1 : current.p0.kind === 'js' ? current.p0 : null;
    return [
      {
        id: 'custom-js',
        name: activeJs ? activeJs.label : 'Custom JS Bot',
        code: activeJs ? activeJs.code : JS_BOT_TEMPLATE,
      },
    ];
  });
  const [editingJsId, setEditingJsId] = useState<string | null>(null);

  // Explicit choices for Player 1 (Blue / P0) and Player 2 (Orange / P1)
  const [p0Choice, setP0Choice] = useState<string>(() => specToChoice(current.p0, 'builtin:pipeline'));
  const [p1Choice, setP1Choice] = useState<string>(() => specToChoice(current.p1, 'builtin:starter'));
  const [swapSeats, setSwapSeats] = useState(false);

  // Bridge status & messaging
  const [bridge, setBridge] = useState<BridgeHealth>({ ok: false });
  const [localDirInput, setLocalDirInput] = useState('');
  const [uploadingSlot, setUploadingSlot] = useState<'p0' | 'p1' | 'any' | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    checkBridgeHealth().then(h => {
      setBridge(h);
      if (h.ok) {
        fetchUploadedBots().then(list => {
          if (list.length > 0) {
            setUploadedNative(prev => {
              const merged = [...list];
              for (const p of prev) {
                if (!merged.some(m => m.id === p.id)) merged.push(p);
              }
              return merged;
            });
          }
        });
      }
    });
  }, []);

  const pickOfficialMap = (m: MapPreset) => {
    setUseCustomMap(false);
    setSelectedMapId(m.id);
    setWidth(m.width);
    setHeight(m.height);
    setSeed(m.seed);
  };

  const assignChoiceToSlot = (choice: string, slot: 'p0' | 'p1' | 'any') => {
    if (slot === 'p0') {
      setP0Choice(choice);
      return;
    }
    if (slot === 'p1') {
      setP1Choice(choice);
      return;
    }
    if (mode === 'hvai') {
      setP1Choice(choice);
    } else {
      // In Bot vs Bot, fill P1 first if P1 is still default builtin, else P2
      if (p0Choice.startsWith('builtin:')) setP0Choice(choice);
      else setP1Choice(choice);
    }
  };

  const handleBotFileUpload = async (file: File, targetSlot: 'p0' | 'p1' | 'any') => {
    setErrorMsg(null);
    const lower = file.name.toLowerCase();
    if (lower.endsWith('.js')) {
      const text = await file.text();
      const id = `js-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const name = file.name.replace(/\.js$/i, '');
      setJsBots(prev => [...prev, { id, name, code: text }]);
      setEditingJsId(id);
      assignChoiceToSlot(`js:${id}`, targetSlot);
      setStatusMsg(`Loaded JS bot "${name}" and assigned it cleanly.`);
      return;
    }

    setUploadingSlot(targetSlot);
    setStatusMsg(`Compiling & registering ${file.name}...`);
    try {
      const bot = await uploadNativeBotFile(file);
      setUploadedNative(prev => [bot, ...prev.filter(x => x.id !== bot.id)]);
      assignChoiceToSlot(`native:${bot.id}`, targetSlot);
      setStatusMsg(`Ready: "${bot.name}" (${bot.cmd}) — assigned to ${targetSlot === 'p0' ? 'Player 1' : targetSlot === 'p1' ? 'Player 2' : mode === 'hvai' ? 'Opponent' : 'slot'}.`);
    } catch (err) {
      setStatusMsg(null);
      setErrorMsg((err as Error).message);
    } finally {
      setUploadingSlot(null);
    }
  };

  const handleRegisterLocalDir = async (targetSlot: 'p0' | 'p1' | 'any' = 'any') => {
    if (!localDirInput.trim()) return;
    setErrorMsg(null);
    setUploadingSlot(targetSlot);
    try {
      const bot = await registerLocalBotDir(localDirInput.trim());
      setUploadedNative(prev => [bot, ...prev.filter(x => x.id !== bot.id)]);
      assignChoiceToSlot(`native:${bot.id}`, targetSlot);
      setLocalDirInput('');
      setStatusMsg(`Connected local folder "${bot.name}" (${bot.cmd}).`);
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setUploadingSlot(null);
    }
  };

  const handleReplayUpload = async (file: File) => {
    setErrorMsg(null);
    try {
      const text = await file.text();
      const json = JSON.parse(text) as ReplayData;
      if (!json || json.format !== 'code-conquest-replay') {
        throw new Error('Not a valid code-conquest-replay JSON file');
      }
      onLoadReplay(json);
    } catch (err) {
      setErrorMsg(`Replay load failed: ${(err as Error).message}`);
    }
  };

  const resolveChoice = (choice: string): SeatSpec => {
    if (choice.startsWith('native:')) {
      const id = choice.slice('native:'.length);
      const found = uploadedNative.find(b => b.id === id);
      if (!found) throw new Error('Selected uploaded bot is not loaded on bridge');
      return { kind: 'native', nativeBotId: found.id, label: found.name };
    }
    if (choice.startsWith('js:')) {
      const id = choice.slice('js:'.length);
      const found = jsBots.find(j => j.id === id) ?? jsBots[0];
      return { kind: 'js', code: found.code, label: found.name };
    }
    const bid = choice.replace(/^builtin:/, '') as BuiltinBotId;
    const meta = BUILTIN_BOTS.find(b => b.id === bid) ?? BUILTIN_BOTS[0];
    return { kind: 'builtin', botId: meta.id, label: meta.name };
  };

  const mapLabel = useCustomMap
    ? `Custom (${width}×${height} · s${seed})`
    : `${MAPS.find(m => m.id === selectedMapId)?.id.toUpperCase() ?? 'M01'} (${width}×${height} · s${seed})`;

  const launch = async () => {
    setErrorMsg(null);
    if (mode === 'remote') {
      if (!bridge.ok) {
        setErrorMsg('Multiplayer server offline. Run `npm run dev` or `npm start` so /api/room endpoints are active.');
        return;
      }
      setRemoteBusy(true);
      try {
        if (remoteAction === 'create') {
          const auth = await createRemoteRoom({
            playerName: remoteName.trim() || 'Player 1',
            mapConfig: { width, height, max_turns: maxTurns },
            numPlayers: 2,
            seed,
            turnTimerSec: remoteTurnTimerSec,
          });
          onJoinRemote(auth, { mapLabel });
        } else {
          if (!joinCode.trim()) throw new Error('Enter the 6-character room code to join');
          const auth = await joinRemoteRoom(joinCode.trim(), {
            playerName: remoteName.trim() || 'Player 2',
            spectator: joinSpectator,
          });
          onJoinRemote(auth, {
            mapLabel: `${auth.snapshot.replay.width}×${auth.snapshot.replay.height} · s${auth.snapshot.replay.seed}`,
          });
        }
      } catch (err) {
        setErrorMsg((err as Error).message);
      } finally {
        setRemoteBusy(false);
      }
      return;
    }

    try {
      let p0: SeatSpec = { kind: 'human', label: 'You' };
      let p1: SeatSpec = { kind: 'human', label: 'Player 2' };
      if (mode === 'hvai') {
        p1 = resolveChoice(p1Choice);
        if (swapSeats) [p0, p1] = [p1, p0];
      } else if (mode === 'aivai') {
        p0 = resolveChoice(p0Choice);
        p1 = resolveChoice(p1Choice);
      }
      onStartMatch({
        mode,
        p0,
        p1,
        width,
        height,
        seed,
        maxTurns,
        mapLabel,
        hotseatPrivacy,
        enforceTurnTimer,
      });
    } catch (err) {
      setErrorMsg((err as Error).message);
    }
  };

  const renderBotSelect = (value: string, onChange: (val: string) => void, ariaLabel: string) => (
    <select className="cc-input" value={value} onChange={e => onChange(e.target.value)} aria-label={ariaLabel}>
      {uploadedNative.length > 0 && (
        <optgroup label="Uploaded Native Bots (.zip / .py / .cpp)">
          {uploadedNative.map(b => (
            <option key={b.id} value={`native:${b.id}`}>
              {b.name} {b.cmd ? `(${b.cmd})` : ''}
            </option>
          ))}
        </optgroup>
      )}
      <optgroup label="Built-in Strategies">
        {BUILTIN_BOTS.map(b => (
          <option key={b.id} value={`builtin:${b.id}`}>
            {b.name} — {b.tagline}
          </option>
        ))}
      </optgroup>
      <optgroup label="In-Browser JavaScript Bots">
        {jsBots.map(j => (
          <option key={j.id} value={`js:${j.id}`}>
            {j.name} (.js)
          </option>
        ))}
      </optgroup>
    </select>
  );

  const activeJsEntry =
    jsBots.find(j => j.id === editingJsId) ??
    (mode === 'aivai' && p0Choice.startsWith('js:')
      ? jsBots.find(j => `js:${j.id}` === p0Choice)
      : p1Choice.startsWith('js:')
      ? jsBots.find(j => `js:${j.id}` === p1Choice)
      : null);

  return (
    <div className="cc-modal-backdrop" onClick={onClose}>
      <div className="cc-modal cc-modal-wide" onClick={e => e.stopPropagation()}>
        <div className="cc-modal-head">
          <div>
            <h2>Match Setup &amp; Bot Upload</h2>
            <p className="cc-dim small">
              Exact C++17 tournament engine · Upload bots (.zip/.py/.cpp/.js), run Bot vs Bot matches, or play remote 2P
            </p>
          </div>
          <button className="cc-btn" onClick={onClose}>
            ✕
          </button>
        </div>

        <div className="cc-seg cc-mode-tabs">
          <button className={mode === 'hvai' ? 'on' : ''} onClick={() => setMode('hvai')}>
            Human vs Bot
          </button>
          <button
            className={mode === 'aivai' ? 'on' : ''}
            onClick={() => {
              setMode('aivai');
              setEnforceTurnTimer(true);
            }}
          >
            Bot vs Bot
          </button>
          <button className={mode === 'solo' ? 'on' : ''} onClick={() => setMode('solo')}>
            Single Player (Solo)
          </button>
          <button className={mode === 'remote' ? 'on' : ''} onClick={() => setMode('remote')}>
            Remote 2P Room
          </button>
          <button className={mode === 'hvh' ? 'on' : ''} onClick={() => setMode('hvh')}>
            2P Local Hotseat
          </button>
        </div>

        {errorMsg && <div className="cc-alert cc-alert-err">{errorMsg}</div>}
        {statusMsg && <div className="cc-alert cc-alert-ok">{statusMsg}</div>}

        <div className="cc-setup-grid">
          <div className="cc-setup-col cc-stack">
            {mode === 'solo' && (
              <div className="cc-panel">
                <h3>Single-Player Economy &amp; Routing Practice</h3>
                <p className="cc-dim small" style={{ marginBottom: 0 }}>
                  Explore official tournament maps alone with Fog of War, portals, mines, oil, and direct 1-click RTS
                  movement to practice fast miner/carrier pipelines and expansion timings without bot pressure.
                </p>
              </div>
            )}

            {mode === 'remote' && (
              <div className="cc-panel">
                <h3>Remote 2-Player Multiplayer</h3>
                <div className="cc-seg" style={{ marginBottom: 10 }}>
                  <button className={remoteAction === 'create' ? 'on' : ''} onClick={() => setRemoteAction('create')}>
                    Create Room
                  </button>
                  <button className={remoteAction === 'join' ? 'on' : ''} onClick={() => setRemoteAction('join')}>
                    Join by Code
                  </button>
                </div>

                <label className="cc-field">
                  <span>Your Display Name</span>
                  <input
                    className="cc-input"
                    value={remoteName}
                    maxLength={24}
                    onChange={e => setRemoteName(e.target.value)}
                    placeholder="Player name"
                  />
                </label>

                {remoteAction === 'join' ? (
                  <>
                    <label className="cc-field" style={{ marginTop: 8 }}>
                      <span>Room Code</span>
                      <input
                        className="cc-input mono"
                        value={joinCode}
                        maxLength={8}
                        onChange={e => setJoinCode(e.target.value.toUpperCase())}
                        placeholder="e.g. K7M3P9"
                      />
                    </label>
                    <label className="cc-check" style={{ marginTop: 8 }}>
                      <input
                        type="checkbox"
                        checked={joinSpectator}
                        onChange={e => setJoinSpectator(e.target.checked)}
                      />
                      <span>Join as Spectator (God-view, read-only)</span>
                    </label>
                  </>
                ) : (
                  <label className="cc-field" style={{ marginTop: 8 }}>
                    <span>Per-Turn Auto-Submit Timer</span>
                    <select
                      className="cc-input"
                      value={remoteTurnTimerSec}
                      onChange={e => setRemoteTurnTimerSec(Number(e.target.value))}
                    >
                      <option value={0}>No limit (wait until both players lock in)</option>
                      <option value={20}>20s per turn</option>
                      <option value={30}>30s per turn</option>
                      <option value={60}>60s per turn</option>
                    </select>
                  </label>
                )}

                <p className="cc-dim small" style={{ marginTop: 10, marginBottom: 0 }}>
                  {bridge.ok ? (
                    <>
                      Server online ({bridge.platform})
                      {bridge.lanIps && bridge.lanIps.length > 0 && (
                        <>
                          {' '}· LAN: <code>http://{bridge.lanIps[0]}:{bridge.serveDist ? bridge.port : 5173}</code>
                        </>
                      )}
                    </>
                  ) : (
                    'Server offline — start with `npm run dev` or `npm start` for remote rooms.'
                  )}
                </p>
              </div>
            )}

            {mode === 'hvh' && (
              <div className="cc-panel">
                <h3>2-Player Local Hotseat</h3>
                <p className="cc-dim small">
                  Play Player 0 and Player 1 alternately on the same screen, with optional privacy handoff shield so
                  neither player peeks at the other&apos;s Fog of War.
                </p>
                <label className="cc-check">
                  <input
                    type="checkbox"
                    checked={hotseatPrivacy}
                    onChange={e => setHotseatPrivacy(e.target.checked)}
                  />
                  <span>Enable Fog-of-War turn handoff curtain</span>
                </label>
              </div>
            )}

            {(mode === 'hvai' || mode === 'aivai') && (
              <>
                {/* Step 1: Shared Bot Upload Library */}
                <div className="cc-panel cc-stack">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                    <h3 style={{ margin: 0 }}>1. Upload Bots (.zip / .py / .cpp / .js)</h3>
                    <span className="small">
                      {bridge.ok ? (
                        <span className="up">
                          Bridge Ready · {bridge.pythonCmd || 'py'} · g++ {bridge.gppVersion ? `v${bridge.gppVersion}` : bridge.hasGpp ? 'ok' : 'no'}
                        </span>
                      ) : (
                        <span className="down">Bridge Offline</span>
                      )}
                    </span>
                  </div>

                  {bridge.ok && (!bridge.bridgeVersion || bridge.bridgeVersion < 2) && (
                    <div className="cc-alert cc-alert-err" style={{ marginBottom: 0 }}>
                      Old bot server detected on port 4175! Restart <code>npm run dev</code> so C++17 uses GCC 15.2.
                    </div>
                  )}

                  <label className="cc-upload-btn">
                    <span>
                      {uploadingSlot === 'any'
                        ? 'Compiling bot...'
                        : '+ Upload Bot File (.zip with bot.cmd, .py, .cpp, or .js)'}
                    </span>
                    <input
                      type="file"
                      accept=".zip,.py,.cpp,.js"
                      hidden
                      disabled={Boolean(uploadingSlot)}
                      onChange={e => {
                        const f = e.target.files?.[0];
                        e.target.value = '';
                        if (f) void handleBotFileUpload(f, 'any');
                      }}
                    />
                  </label>

                  <div className="cc-row">
                    <input
                      className="cc-input"
                      placeholder="Or link local bot folder containing bot.cmd..."
                      value={localDirInput}
                      onChange={e => setLocalDirInput(e.target.value)}
                    />
                    <button
                      className="cc-btn"
                      onClick={() => void handleRegisterLocalDir('any')}
                      disabled={!bridge.ok || Boolean(uploadingSlot)}
                    >
                      Link
                    </button>
                  </div>

                  {uploadedNative.length > 0 && (
                    <div className="cc-bot-chips">
                      {uploadedNative.map(b => (
                        <span key={b.id} className="cc-bot-chip">
                          <b>{b.name}</b>
                          {mode === 'aivai' ? (
                            <>
                              <button
                                className={`cc-btn cc-btn-sm ${p0Choice === `native:${b.id}` ? 'on' : ''}`}
                                onClick={() => setP0Choice(`native:${b.id}`)}
                                title={`Set ${b.name} as Player 1 (Blue)`}
                              >
                                P1
                              </button>
                              <button
                                className={`cc-btn cc-btn-sm ${p1Choice === `native:${b.id}` ? 'on' : ''}`}
                                onClick={() => setP1Choice(`native:${b.id}`)}
                                title={`Set ${b.name} as Player 2 (Orange)`}
                              >
                                P2
                              </button>
                            </>
                          ) : (
                            <button
                              className={`cc-btn cc-btn-sm ${p1Choice === `native:${b.id}` ? 'on' : ''}`}
                              onClick={() => setP1Choice(`native:${b.id}`)}
                            >
                              Select
                            </button>
                          )}
                        </span>
                      ))}
                    </div>
                  )}
                </div>

                {/* Step 2: Symmetric Seat Selection */}
                <div className="cc-panel cc-stack">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                    <h3 style={{ margin: 0 }}>
                      {mode === 'aivai' ? '2. Select Matchup (Player 1 vs Player 2)' : '2. Select Opponent Bot'}
                    </h3>
                    {mode === 'aivai' && (
                      <button
                        className="cc-btn cc-btn-sm"
                        onClick={() => {
                          setP0Choice(p1Choice);
                          setP1Choice(p0Choice);
                        }}
                        title="Swap Player 1 and Player 2 bots"
                      >
                        ⇄ Swap Sides
                      </button>
                    )}
                  </div>

                  {mode === 'aivai' && (
                    <div className="cc-seat-box" style={{ ['--pc' as string]: PLAYER_COLORS[0] }}>
                      <div className="cc-seat-box-head">
                        <span className="cc-seat-box-title">
                          <Emblem p={0} size={14} /> Player 1 (Blue · P0)
                        </span>
                        <label className="cc-btn cc-btn-sm" style={{ cursor: 'pointer' }}>
                          {uploadingSlot === 'p0' ? 'Uploading...' : '+ Upload P1'}
                          <input
                            type="file"
                            accept=".zip,.py,.cpp,.js"
                            hidden
                            disabled={Boolean(uploadingSlot)}
                            onChange={e => {
                              const f = e.target.files?.[0];
                              e.target.value = '';
                              if (f) void handleBotFileUpload(f, 'p0');
                            }}
                          />
                        </label>
                      </div>
                      {renderBotSelect(p0Choice, setP0Choice, 'Player 1 Bot')}
                    </div>
                  )}

                  <div
                    className="cc-seat-box"
                    style={{ ['--pc' as string]: mode === 'aivai' ? PLAYER_COLORS[1] : PLAYER_COLORS[1] }}
                  >
                    <div className="cc-seat-box-head">
                      <span className="cc-seat-box-title">
                        <Emblem p={1} size={14} />{' '}
                        {mode === 'aivai' ? 'Player 2 (Orange · P1)' : 'Opponent Bot'}
                      </span>
                      <label className="cc-btn cc-btn-sm" style={{ cursor: 'pointer' }}>
                        {uploadingSlot === 'p1' ? 'Uploading...' : mode === 'aivai' ? '+ Upload P2' : '+ Upload Bot'}
                        <input
                          type="file"
                          accept=".zip,.py,.cpp,.js"
                          hidden
                          disabled={Boolean(uploadingSlot)}
                          onChange={e => {
                            const f = e.target.files?.[0];
                            e.target.value = '';
                            if (f) void handleBotFileUpload(f, 'p1');
                          }}
                        />
                      </label>
                    </div>
                    {renderBotSelect(p1Choice, setP1Choice, 'Player 2 Bot')}
                  </div>

                  {mode === 'hvai' && (
                    <label className="cc-check">
                      <input type="checkbox" checked={swapSeats} onChange={e => setSwapSeats(e.target.checked)} />
                      <span>Swap seats (Play as P1 Orange instead of P0 Blue)</span>
                    </label>
                  )}

                  {activeJsEntry && (
                    <div className="cc-stack">
                      <div className="small cc-dim">Editing JS Bot: <b>{activeJsEntry.name}</b></div>
                      <textarea
                        className="cc-input mono cc-textarea"
                        rows={5}
                        value={activeJsEntry.code}
                        onChange={e => {
                          const code = e.target.value;
                          setJsBots(prev => prev.map(j => (j.id === activeJsEntry.id ? { ...j, code } : j)));
                        }}
                      />
                    </div>
                  )}

                  <label className="cc-check">
                    <input
                      type="checkbox"
                      checked={enforceTurnTimer}
                      onChange={e => setEnforceTurnTimer(e.target.checked)}
                    />
                    <span>Enforce official 250ms turn timer (4th timeout eliminates)</span>
                  </label>

                  <div className="cc-elim-note">
                    <b>Match Elimination Rules:</b> A team is immediately eliminated when it has{' '}
                    <b>0 rovers &amp; bank &lt; 70 ore</b>, its bot <b>crashes</b>, its bot{' '}
                    <b>stops reading input</b>, or it <b>exceeds 3 timeouts</b> (4th timeout eliminates).
                  </div>
                </div>
              </>
            )}
          </div>

          <div className="cc-setup-col">
            {!(mode === 'remote' && remoteAction === 'join') && (
              <div className="cc-panel">
                <h3>Tournament Map &amp; Config</h3>
                <div className="cc-map-grid">
                  {MAPS.map(m => (
                    <button
                      key={m.id}
                      className={`cc-map-pill ${!useCustomMap && selectedMapId === m.id ? 'on' : ''}`}
                      onClick={() => pickOfficialMap(m)}
                      title={`Ore: ${m.ore} · Rock: ${m.rock_pct}% · Mines: ${m.mines}% (${m.width}x${m.height} seed ${m.seed})`}
                    >
                      <b>{m.id.toUpperCase()}</b>
                      <span>
                        {m.width}×{m.height}
                      </span>
                    </button>
                  ))}
                </div>

                <div className="cc-dims-row">
                  <label className="cc-field">
                    <span>Width</span>
                    <input
                      className="cc-input"
                      type="number"
                      min={16}
                      max={64}
                      value={width}
                      onChange={e => {
                        setUseCustomMap(true);
                        setWidth(Math.max(16, Math.min(64, Number(e.target.value) || 36)));
                      }}
                    />
                  </label>
                  <label className="cc-field">
                    <span>Height</span>
                    <input
                      className="cc-input"
                      type="number"
                      min={16}
                      max={64}
                      value={height}
                      onChange={e => {
                        setUseCustomMap(true);
                        setHeight(Math.max(16, Math.min(64, Number(e.target.value) || 24)));
                      }}
                    />
                  </label>
                  <label className="cc-field">
                    <span>Seed</span>
                    <input
                      className="cc-input"
                      type="number"
                      value={seed}
                      onChange={e => {
                        setUseCustomMap(true);
                        setSeed(Number(e.target.value) || 1);
                      }}
                    />
                  </label>
                  <label className="cc-field">
                    <span>Turns</span>
                    <input
                      className="cc-input"
                      type="number"
                      min={30}
                      max={1000}
                      value={maxTurns}
                      onChange={e => setMaxTurns(Math.max(30, Math.min(1000, Number(e.target.value) || 300)))}
                    />
                  </label>
                </div>
                <button
                  className="cc-btn"
                  style={{ marginTop: 8, width: '100%' }}
                  onClick={() => {
                    setUseCustomMap(true);
                    setSeed(Math.floor(Math.random() * 999999) + 1);
                  }}
                >
                  Randomize Seed
                </button>
              </div>
            )}

            <div className="cc-panel" style={{ marginTop: !(mode === 'remote' && remoteAction === 'join') ? 12 : 0 }}>
              <h3>Load `replay.json` to Inspect or Take Over</h3>
              <p className="cc-dim small">
                Drop any match replay generated by the C++ engine or this simulator to step through turns, toggle Fog of
                War, and click <b>Take Over Here</b> to play manually from any turn!
              </p>
              <label className="cc-upload-btn">
                <span>Upload `replay.json`</span>
                <input
                  type="file"
                  accept=".json,application/json"
                  hidden
                  onChange={e => {
                    const f = e.target.files?.[0];
                    if (f) void handleReplayUpload(f);
                  }}
                />
              </label>
            </div>
          </div>
        </div>

        <div className="cc-modal-foot">
          <button className="cc-btn" onClick={onClose}>
            Cancel
          </button>
          <button className="cc-btn cc-btn-primary" onClick={launch} disabled={remoteBusy || Boolean(uploadingSlot)}>
            {remoteBusy
              ? 'Connecting...'
              : mode === 'remote'
              ? remoteAction === 'create'
                ? 'Create Remote Room & Play'
                : joinSpectator
                ? 'Watch Room'
                : 'Join Room as Player'
              : mode === 'aivai'
              ? 'Start Bot vs Bot Match'
              : 'Launch Match'}
          </button>
        </div>
      </div>
    </div>
  );
};
