import React, { useEffect, useState } from 'react';
import { BUILTIN_BOTS, type BuiltinBotId } from '../bots/builtinBots.ts';
import {
  checkBridgeHealth,
  fetchUploadedBots,
  registerLocalBotDir,
  saveJsBotToDb,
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

type PendingUpload =
  | { source: 'file'; file: File; targetSlot: 'p0' | 'p1' | 'any' }
  | { source: 'dir'; dirPath: string; targetSlot: 'p0' | 'p1' | 'any' };

const MAPS: MapPreset[] = mapsJson.maps;

function specToChoice(spec: SeatSpec, fallback: string): string {
  if (spec.kind === 'builtin') return `builtin:${spec.botId}`;
  if (spec.kind === 'native') return `db:${spec.nativeBotId}`;
  if (spec.kind === 'js') return 'draft-js';
  return fallback;
}

function defaultNameFromFilename(filename: string): string {
  return filename.replace(/\.(zip|py|cpp|js)$/i, '').replace(/[_-]+/g, ' ').trim() || 'My Bot';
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

  // Public Shared Bot Database (persistent across all users, no login)
  const [sharedBots, setSharedBots] = useState<UploadedBotInfo[]>(() => {
    const initial: UploadedBotInfo[] = [];
    for (const s of [current.p0, current.p1]) {
      if (s.kind === 'native' && !initial.some(x => x.id === s.nativeBotId)) {
        initial.push({ id: s.nativeBotId, name: s.label, cmd: '', kind: 'zip' });
      }
    }
    return initial;
  });

  // Fallback / local JS draft editor
  const [draftJs, setDraftJs] = useState<JsBotEntry>(() => {
    const activeJs = current.p1.kind === 'js' ? current.p1 : current.p0.kind === 'js' ? current.p0 : null;
    return {
      id: 'draft-js',
      name: activeJs ? activeJs.label : 'Custom JS Bot',
      code: activeJs ? activeJs.code : JS_BOT_TEMPLATE,
    };
  });

  // Player 1 (Blue / P0) and Player 2 (Orange / P1) choices
  const [p0Choice, setP0Choice] = useState<string>(() => specToChoice(current.p0, 'builtin:pipeline'));
  const [p1Choice, setP1Choice] = useState<string>(() => specToChoice(current.p1, 'builtin:starter'));
  const [swapSeats, setSwapSeats] = useState(false);

  // Pending Upload Naming Prompt
  const [pendingUpload, setPendingUpload] = useState<PendingUpload | null>(null);
  const [pendingName, setPendingName] = useState('');

  // Bridge status & feedback
  const [bridge, setBridge] = useState<BridgeHealth>({ ok: false });
  const [localDirInput, setLocalDirInput] = useState('');
  const [savingBot, setSavingBot] = useState(false);
  const [loadingDb, setLoadingDb] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const refreshBotDb = async () => {
    setLoadingDb(true);
    try {
      const list = await fetchUploadedBots();
      setSharedBots(list);
    } finally {
      setLoadingDb(false);
    }
  };

  useEffect(() => {
    checkBridgeHealth().then(h => {
      setBridge(h);
      if (h.ok) {
        void refreshBotDb();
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
    } else if (p0Choice.startsWith('builtin:')) {
      setP0Choice(choice);
    } else {
      setP1Choice(choice);
    }
  };

  const queueFileForNaming = (file: File, targetSlot: 'p0' | 'p1' | 'any') => {
    setErrorMsg(null);
    setPendingUpload({ source: 'file', file, targetSlot });
    setPendingName(defaultNameFromFilename(file.name));
  };

  const queueDirForNaming = (targetSlot: 'p0' | 'p1' | 'any' = 'any') => {
    const dirPath = localDirInput.trim();
    if (!dirPath) return;
    setErrorMsg(null);
    const parts = dirPath.split(/[/\\]+/).filter(Boolean);
    setPendingUpload({ source: 'dir', dirPath, targetSlot });
    setPendingName(parts[parts.length - 1] || 'Local Bot');
  };

  const confirmUploadWithName = async () => {
    if (!pendingUpload) return;
    const cleanName = pendingName.trim();
    if (!cleanName) {
      setErrorMsg('Please enter a name for this bot before saving.');
      return;
    }

    setErrorMsg(null);
    setSavingBot(true);
    setStatusMsg(`Saving "${cleanName}" to shared bot database...`);
    try {
      let saved: UploadedBotInfo;
      if (pendingUpload.source === 'dir') {
        saved = await registerLocalBotDir(pendingUpload.dirPath, cleanName);
        setLocalDirInput('');
      } else {
        const lower = pendingUpload.file.name.toLowerCase();
        if (lower.endsWith('.js') && !bridge.ok) {
          // Static fallback if bridge is unavailable
          const code = await pendingUpload.file.text();
          setDraftJs({ id: 'draft-js', name: cleanName, code });
          assignChoiceToSlot('draft-js', pendingUpload.targetSlot);
          setPendingUpload(null);
          setPendingName('');
          setStatusMsg(`Loaded "${cleanName}" (.js) into browser session.`);
          return;
        }
        saved = await uploadNativeBotFile(pendingUpload.file, cleanName);
      }

      setSharedBots(prev => [saved, ...prev.filter(x => x.id !== saved.id)]);
      assignChoiceToSlot(`db:${saved.id}`, pendingUpload.targetSlot);
      setPendingUpload(null);
      setPendingName('');
      setStatusMsg(
        `Saved "${saved.name}" (${saved.kind ?? 'bot'}) to shared database — anyone can now select it!`
      );
    } catch (err) {
      setStatusMsg(null);
      setErrorMsg((err as Error).message);
    } finally {
      setSavingBot(false);
    }
  };

  const handlePublishDraftJs = async () => {
    const name = draftJs.name.trim();
    if (!name) {
      setErrorMsg('Enter a name for your JavaScript bot before publishing.');
      return;
    }
    setErrorMsg(null);
    setSavingBot(true);
    try {
      const saved = await saveJsBotToDb(name, draftJs.code);
      setSharedBots(prev => [saved, ...prev.filter(x => x.id !== saved.id)]);
      if (p0Choice === 'draft-js') setP0Choice(`db:${saved.id}`);
      if (p1Choice === 'draft-js') setP1Choice(`db:${saved.id}`);
      setStatusMsg(`Published "${saved.name}" (.js) to shared database!`);
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setSavingBot(false);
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
    if (choice.startsWith('db:')) {
      const id = choice.slice('db:'.length);
      const found = sharedBots.find(b => b.id === id);
      if (!found) throw new Error('Selected bot is no longer in the shared database (click Refresh DB)');
      if (found.kind === 'js') {
        return { kind: 'js', code: found.jsCode || '', label: found.name };
      }
      return { kind: 'native', nativeBotId: found.id, label: found.name };
    }
    if (choice === 'draft-js') {
      return { kind: 'js', code: draftJs.code, label: draftJs.name.trim() || 'Custom JS Bot' };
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
      {sharedBots.length > 0 && (
        <optgroup label={`Shared Bot Database (${sharedBots.length}) — Uploaded by Anyone`}>
          {sharedBots.map(b => (
            <option key={b.id} value={`db:${b.id}`}>
              {b.name} [{b.kind || 'bot'}]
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
      <optgroup label="In-Browser Draft">
        <option value="draft-js">{draftJs.name || 'Custom JS Bot'} (Draft Editor)</option>
      </optgroup>
    </select>
  );

  const showDraftEditor = (mode === 'aivai' && p0Choice === 'draft-js') || p1Choice === 'draft-js';

  return (
    <div className="cc-modal-backdrop" onClick={onClose}>
      <div className="cc-modal cc-modal-wide" onClick={e => e.stopPropagation()}>
        <div className="cc-modal-head">
          <div>
            <h2>Code Conquest Arena · Match Setup</h2>
            <p className="cc-dim small">
              Open access (no login) · Upload bots to the shared database so anyone can battle them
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
                <h3>Remote 2-Player Multiplayer (No Login)</h3>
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
                {/* Step 1: Public Shared Bot Database */}
                <div className="cc-panel cc-stack">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                    <h3 style={{ margin: 0 }}>1. Shared Bot Database ({sharedBots.length})</h3>
                    <div className="cc-row">
                      <button
                        className="cc-btn cc-btn-sm"
                        onClick={() => void refreshBotDb()}
                        disabled={!bridge.ok || loadingDb}
                        title="Reload bots uploaded by other players"
                      >
                        {loadingDb ? 'Sync...' : '↻ Refresh DB'}
                      </button>
                      <span className="small">
                        {bridge.ok ? (
                          <span className="up">
                            Online · {bridge.pythonCmd || 'py'} · g++ {bridge.gppVersion ? `v${bridge.gppVersion}` : bridge.hasGpp ? 'ok' : 'no'}
                          </span>
                        ) : (
                          <span className="down">Server Offline</span>
                        )}
                      </span>
                    </div>
                  </div>

                  {bridge.ok && (!bridge.bridgeVersion || bridge.bridgeVersion < 2) && (
                    <div className="cc-alert cc-alert-err" style={{ marginBottom: 0 }}>
                      Old server on port 4175! Restart <code>npm run dev</code> / <code>npm start</code> for C++17 GCC 15.2.
                    </div>
                  )}

                  {/* Inline Naming Step triggered right when user picks any file/folder */}
                  {pendingUpload ? (
                    <div className="cc-seat-box" style={{ ['--pc' as string]: '#38bdf8' }}>
                      <div className="small">
                        <b>Name Your Bot</b> —{' '}
                        <span className="cc-dim">
                          {pendingUpload.source === 'file' ? pendingUpload.file.name : pendingUpload.dirPath}
                        </span>
                      </div>
                      <form
                        className="cc-row"
                        onSubmit={e => {
                          e.preventDefault();
                          void confirmUploadWithName();
                        }}
                      >
                        <input
                          className="cc-input"
                          autoFocus
                          maxLength={48}
                          placeholder="Enter a name for this bot (visible to everyone)..."
                          value={pendingName}
                          onChange={e => setPendingName(e.target.value)}
                          disabled={savingBot}
                        />
                        <button type="submit" className="cc-btn cc-btn-primary" disabled={savingBot}>
                          {savingBot ? 'Saving...' : 'Save to DB'}
                        </button>
                        <button
                          type="button"
                          className="cc-btn"
                          disabled={savingBot}
                          onClick={() => {
                            setPendingUpload(null);
                            setPendingName('');
                          }}
                        >
                          Cancel
                        </button>
                      </form>
                    </div>
                  ) : (
                    <>
                      <label className="cc-upload-btn">
                        <span>+ Upload Bot to Shared Database (.zip, .py, .cpp, .js)</span>
                        <input
                          type="file"
                          accept=".zip,.py,.cpp,.js"
                          hidden
                          disabled={savingBot}
                          onChange={e => {
                            const f = e.target.files?.[0];
                            e.target.value = '';
                            if (f) queueFileForNaming(f, 'any');
                          }}
                        />
                      </label>

                      <div className="cc-row">
                        <input
                          className="cc-input"
                          placeholder="Or connect local folder containing bot.cmd..."
                          value={localDirInput}
                          onChange={e => setLocalDirInput(e.target.value)}
                        />
                        <button
                          className="cc-btn"
                          onClick={() => queueDirForNaming('any')}
                          disabled={!bridge.ok || savingBot || !localDirInput.trim()}
                        >
                          Link
                        </button>
                      </div>
                    </>
                  )}

                  {sharedBots.length > 0 ? (
                    <div className="cc-bot-chips">
                      {sharedBots.map(b => (
                        <span key={b.id} className="cc-bot-chip" title={b.cmd}>
                          <b>{b.name}</b>
                          <span className="cc-dim" style={{ fontSize: '0.72rem' }}>
                            {b.kind || 'bot'}
                          </span>
                          {mode === 'aivai' ? (
                            <>
                              <button
                                className={`cc-btn cc-btn-sm ${p0Choice === `db:${b.id}` ? 'on' : ''}`}
                                onClick={() => setP0Choice(`db:${b.id}`)}
                                title={`Set ${b.name} as Player 1 (Blue)`}
                              >
                                P1
                              </button>
                              <button
                                className={`cc-btn cc-btn-sm ${p1Choice === `db:${b.id}` ? 'on' : ''}`}
                                onClick={() => setP1Choice(`db:${b.id}`)}
                                title={`Set ${b.name} as Player 2 (Orange)`}
                              >
                                P2
                              </button>
                            </>
                          ) : (
                            <button
                              className={`cc-btn cc-btn-sm ${p1Choice === `db:${b.id}` ? 'on' : ''}`}
                              onClick={() => setP1Choice(`db:${b.id}`)}
                            >
                              Select
                            </button>
                          )}
                        </span>
                      ))}
                    </div>
                  ) : (
                    <div className="cc-dim small">No bots uploaded yet — upload yours above to store it for everyone.</div>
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
                          + Upload P1
                          <input
                            type="file"
                            accept=".zip,.py,.cpp,.js"
                            hidden
                            disabled={savingBot}
                            onChange={e => {
                              const f = e.target.files?.[0];
                              e.target.value = '';
                              if (f) queueFileForNaming(f, 'p0');
                            }}
                          />
                        </label>
                      </div>
                      {renderBotSelect(p0Choice, setP0Choice, 'Player 1 Bot')}
                    </div>
                  )}

                  <div className="cc-seat-box" style={{ ['--pc' as string]: PLAYER_COLORS[1] }}>
                    <div className="cc-seat-box-head">
                      <span className="cc-seat-box-title">
                        <Emblem p={1} size={14} /> {mode === 'aivai' ? 'Player 2 (Orange · P1)' : 'Opponent Bot'}
                      </span>
                      <label className="cc-btn cc-btn-sm" style={{ cursor: 'pointer' }}>
                        {mode === 'aivai' ? '+ Upload P2' : '+ Upload Bot'}
                        <input
                          type="file"
                          accept=".zip,.py,.cpp,.js"
                          hidden
                          disabled={savingBot}
                          onChange={e => {
                            const f = e.target.files?.[0];
                            e.target.value = '';
                            if (f) queueFileForNaming(f, 'p1');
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

                  {showDraftEditor && (
                    <div className="cc-stack">
                      <div className="cc-row">
                        <input
                          className="cc-input"
                          placeholder="Name your JS bot..."
                          value={draftJs.name}
                          onChange={e => setDraftJs(prev => ({ ...prev, name: e.target.value }))}
                        />
                        <button
                          className="cc-btn"
                          disabled={!bridge.ok || savingBot}
                          onClick={() => void handlePublishDraftJs()}
                        >
                          Publish to DB
                        </button>
                      </div>
                      <textarea
                        className="cc-input mono cc-textarea"
                        rows={5}
                        value={draftJs.code}
                        onChange={e => setDraftJs(prev => ({ ...prev, code: e.target.value }))}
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
          <button className="cc-btn cc-btn-primary" onClick={launch} disabled={remoteBusy || savingBot}>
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
