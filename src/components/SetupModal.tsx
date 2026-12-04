import React, { useEffect, useState } from 'react';
import { BUILTIN_BOTS, type BuiltinBotId } from '../bots/builtinBots.ts';
import { checkBridgeHealth, registerLocalBotDir, uploadNativeBotFile, type BridgeHealth } from '../bots/bridgeBot.ts';
import { JS_BOT_TEMPLATE } from '../bots/workerBot.ts';
import mapsJson from '../data/maps.json';
import type { MapPreset, ReplayData } from '../engine/types.ts';
import { createRemoteRoom, joinRemoteRoom, type RoomAuthResponse } from '../multiplayer/roomClient.ts';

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

const MAPS: MapPreset[] = mapsJson.maps;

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

  // Bot selections
  const [p0Builtin, setP0Builtin] = useState<BuiltinBotId>('pipeline');
  const [p1Source, setP1Source] = useState<'builtin' | 'js' | 'native'>(
    current.p1.kind === 'js' ? 'js' : current.p1.kind === 'native' ? 'native' : 'builtin'
  );
  const [p1Builtin, setP1Builtin] = useState<BuiltinBotId>(
    current.p1.kind === 'builtin' ? current.p1.botId : 'starter'
  );
  const [jsName, setJsName] = useState('Custom JS Bot');
  const [jsCode, setJsCode] = useState(current.p1.kind === 'js' ? current.p1.code : JS_BOT_TEMPLATE);

  // Bridge state for native .zip / .py / .cpp bots
  const [bridge, setBridge] = useState<BridgeHealth>({ ok: false });
  const [nativeBot, setNativeBot] = useState<{ id: string; name: string; cmd: string } | null>(
    current.p1.kind === 'native' ? { id: current.p1.nativeBotId, name: current.p1.label, cmd: '' } : null
  );
  const [localDirInput, setLocalDirInput] = useState('');
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [swapSeats, setSwapSeats] = useState(false);

  useEffect(() => {
    checkBridgeHealth().then(setBridge);
  }, []);

  const pickOfficialMap = (m: MapPreset) => {
    setUseCustomMap(false);
    setSelectedMapId(m.id);
    setWidth(m.width);
    setHeight(m.height);
    setSeed(m.seed);
  };

  const handleJsFileUpload = async (file: File) => {
    setErrorMsg(null);
    const text = await file.text();
    setJsName(file.name.replace(/\.js$/i, ''));
    setJsCode(text);
    setP1Source('js');
    setStatusMsg(`Loaded JS bot "${file.name}" into browser Web Worker.`);
  };

  const handleNativeUpload = async (file: File) => {
    setErrorMsg(null);
    setStatusMsg(`Uploading ${file.name} to bot bridge...`);
    try {
      const bot = await uploadNativeBotFile(file);
      setNativeBot(bot);
      setP1Source('native');
      setStatusMsg(`Compiled & registered "${bot.name}" (${bot.cmd}).`);
    } catch (err) {
      setStatusMsg(null);
      setErrorMsg((err as Error).message);
    }
  };

  const handleRegisterLocalDir = async () => {
    if (!localDirInput.trim()) return;
    setErrorMsg(null);
    try {
      const bot = await registerLocalBotDir(localDirInput.trim());
      setNativeBot(bot);
      setP1Source('native');
      setStatusMsg(`Connected local folder "${bot.name}" (${bot.cmd}).`);
    } catch (err) {
      setErrorMsg((err as Error).message);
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

    const resolveAi = (): SeatSpec => {
      if (p1Source === 'js') return { kind: 'js', code: jsCode, label: jsName };
      if (p1Source === 'native') {
        if (!nativeBot) throw new Error('Upload a .zip/.py/.cpp bot or connect a local bot directory first');
        return { kind: 'native', nativeBotId: nativeBot.id, label: nativeBot.name };
      }
      const meta = BUILTIN_BOTS.find(b => b.id === p1Builtin)!;
      return { kind: 'builtin', botId: p1Builtin, label: meta.name };
    };

    try {
      let p0: SeatSpec = { kind: 'human', label: 'You' };
      let p1: SeatSpec = { kind: 'human', label: 'Player 2' };
      if (mode === 'hvai') {
        p1 = resolveAi();
        if (swapSeats) [p0, p1] = [p1, p0];
      } else if (mode === 'aivai') {
        const meta0 = BUILTIN_BOTS.find(b => b.id === p0Builtin)!;
        p0 = { kind: 'builtin', botId: p0Builtin, label: meta0.name };
        p1 = resolveAi();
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

  return (
    <div className="cc-modal-backdrop" onClick={onClose}>
      <div className="cc-modal cc-modal-wide" onClick={e => e.stopPropagation()}>
        <div className="cc-modal-head">
          <div>
            <h2>Match Setup &amp; Bot Upload</h2>
            <p className="cc-dim small">
              Exact C++17 tournament engine · Remote 2-player rooms, Uploaded Bot (.zip/.py/.cpp/.js), or Replay Takeover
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
          <button className={mode === 'solo' ? 'on' : ''} onClick={() => setMode('solo')}>
            Single Player (Solo)
          </button>
          <button className={mode === 'remote' ? 'on' : ''} onClick={() => setMode('remote')}>
            Remote 2P Room
          </button>
          <button className={mode === 'hvh' ? 'on' : ''} onClick={() => setMode('hvh')}>
            2P Local Hotseat
          </button>
          <button className={mode === 'aivai' ? 'on' : ''} onClick={() => setMode('aivai')}>
            Bot vs Bot
          </button>
        </div>

        {errorMsg && <div className="cc-alert cc-alert-err">{errorMsg}</div>}
        {statusMsg && <div className="cc-alert cc-alert-ok">{statusMsg}</div>}

        <div className="cc-setup-grid">
          <div className="cc-setup-col">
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
              <div className="cc-panel">
                <h3>{mode === 'aivai' ? 'Player 1 (Blue) vs Player 2 (Orange)' : 'Opponent Bot'}</h3>

                {mode === 'hvai' && (
                  <label className="cc-check" style={{ marginBottom: 10 }}>
                    <input type="checkbox" checked={swapSeats} onChange={e => setSwapSeats(e.target.checked)} />
                    <span>Swap seats (Play as P1 Orange instead of P0 Blue)</span>
                  </label>
                )}

                {mode === 'aivai' && (
                  <label className="cc-field" style={{ marginBottom: 10 }}>
                    <span>Player 0 Built-in Strategy</span>
                    <select
                      className="cc-input"
                      value={p0Builtin}
                      onChange={e => setP0Builtin(e.target.value as BuiltinBotId)}
                    >
                      {BUILTIN_BOTS.map(b => (
                        <option key={b.id} value={b.id}>
                          {b.name}
                        </option>
                      ))}
                    </select>
                  </label>
                )}

                <div className="cc-seg" style={{ marginBottom: 10 }}>
                  <button className={p1Source === 'builtin' ? 'on' : ''} onClick={() => setP1Source('builtin')}>
                    Built-in Bots
                  </button>
                  <button className={p1Source === 'native' ? 'on' : ''} onClick={() => setP1Source('native')}>
                    Upload .zip / .py / .cpp
                  </button>
                  <button className={p1Source === 'js' ? 'on' : ''} onClick={() => setP1Source('js')}>
                    In-Browser .js
                  </button>
                </div>

                {p1Source === 'builtin' && (
                  <div className="cc-bot-list">
                    {BUILTIN_BOTS.map(b => (
                      <button
                        key={b.id}
                        className={`cc-bot-card ${p1Builtin === b.id ? 'on' : ''}`}
                        onClick={() => setP1Builtin(b.id)}
                      >
                        <strong>{b.name}</strong>
                        <span>{b.tagline}</span>
                      </button>
                    ))}
                  </div>
                )}

                {p1Source === 'native' && (
                  <div className="cc-stack">
                    <div className="cc-dim small">
                      Bridge:{' '}
                      {bridge.ok ? (
                        <span className="up">
                          Connected ({bridge.platform} · Python={bridge.pythonCmd || 'none'} · g++=
                          {bridge.hasGpp ? (bridge.gppVersion ? `v${bridge.gppVersion}` : 'yes') : 'no'})
                        </span>
                      ) : (
                        <span className="down">Offline (run `npm run dev` or `npm start`)</span>
                      )}
                    </div>
                    {bridge.ok && (!bridge.bridgeVersion || bridge.bridgeVersion < 2) && (
                      <div className="cc-alert cc-alert-err">
                        Old bot server detected on port 4175! Please stop &amp; restart <code>npm run dev</code> (or
                        close older terminal processes using port 4175) so C++17 compilation uses GCC 15.2.
                      </div>
                    )}
                    <label className="cc-upload-btn">
                      <span>Choose Bot `.zip` (with `bot.cmd`), `.py`, or `.cpp`</span>
                      <input
                        type="file"
                        accept=".zip,.py,.cpp"
                        hidden
                        onChange={e => {
                          const f = e.target.files?.[0];
                          e.target.value = '';
                          if (f) handleNativeUpload(f);
                        }}
                      />
                    </label>
                    <div className="cc-row">
                      <input
                        className="cc-input"
                        placeholder="Or paste folder path containing bot.cmd..."
                        value={localDirInput}
                        onChange={e => setLocalDirInput(e.target.value)}
                      />
                      <button className="cc-btn" onClick={handleRegisterLocalDir} disabled={!bridge.ok}>
                        Link
                      </button>
                    </div>
                    {nativeBot && (
                      <div className="cc-alert cc-alert-ok">
                        Active: <b>{nativeBot.name}</b> (<code>{nativeBot.cmd}</code>)
                      </div>
                    )}
                    <label className="cc-check">
                      <input
                        type="checkbox"
                        checked={enforceTurnTimer}
                        onChange={e => setEnforceTurnTimer(e.target.checked)}
                      />
                      <span>Enforce strict 250ms / 3-strike timeout (disable while thinking slowly)</span>
                    </label>
                  </div>
                )}

                {p1Source === 'js' && (
                  <div className="cc-stack">
                    <label className="cc-upload-btn">
                      <span>Load `.js` Bot Script</span>
                      <input
                        type="file"
                        accept=".js"
                        hidden
                        onChange={e => {
                          const f = e.target.files?.[0];
                          e.target.value = '';
                          if (f) handleJsFileUpload(f);
                        }}
                      />
                    </label>
                    <textarea
                      className="cc-input mono cc-textarea"
                      rows={7}
                      value={jsCode}
                      onChange={e => setJsCode(e.target.value)}
                    />
                  </div>
                )}
              </div>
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
                    if (f) handleReplayUpload(f);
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
          <button className="cc-btn cc-btn-primary" onClick={launch} disabled={remoteBusy}>
            {remoteBusy
              ? 'Connecting...'
              : mode === 'remote'
              ? remoteAction === 'create'
                ? 'Create Remote Room & Play'
                : joinSpectator
                ? 'Watch Room'
                : 'Join Room as Player'
              : 'Launch Match'}
          </button>
        </div>
      </div>
    </div>
  );
};
