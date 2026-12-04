import type { Action, MatchResult, ReplayData } from '../engine/types.ts';

export interface RoomSeatInfo {
  index: number;
  name: string;
  joined: boolean;
  connected: boolean;
  submitted: boolean;
  locked: boolean;
  alive: boolean;
  bank: number;
}

export interface RoomMemorySnapshot {
  explored: number[];
  visible: number[];
  sensed: number[];
  ore: number[];
  coins: number[];
  knownPortals: number[];
}

export interface SerializedSubmission {
  upgrade: number;
  spawn: number;
  acts: Record<string, Action>;
}

export interface RoomSnapshot {
  code: string;
  status: 'waiting' | 'playing' | 'finished';
  seat: number | null;
  spectator: boolean;
  turn: number;
  maxTurns: number;
  turnTimerSec: number;
  turnDeadlineMs: number | null;
  players: RoomSeatInfo[];
  fullView: boolean;
  replay: ReplayData;
  memory: RoomMemorySnapshot | null;
  mySubmission: SerializedSubmission | null;
  myLocked: boolean;
  result: MatchResult | null;
}

export interface RoomAuthResponse {
  code: string;
  seat: number | null;
  token: string;
  snapshot: RoomSnapshot;
}

export async function createRemoteRoom(params: {
  playerName: string;
  mapConfig: Record<string, number>;
  numPlayers?: number;
  seed: number;
  turnTimerSec?: number;
}): Promise<RoomAuthResponse> {
  const res = await fetch('/api/room/create', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || 'Failed to create room');
  return data;
}

export async function joinRemoteRoom(
  code: string,
  params: { playerName: string; spectator?: boolean }
): Promise<RoomAuthResponse> {
  const cleanCode = encodeURIComponent(code.trim().toUpperCase());
  const res = await fetch(`/api/room/${cleanCode}/join`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || 'Failed to join room');
  return data;
}

export async function fetchRoomState(code: string, token: string): Promise<RoomSnapshot> {
  const cleanCode = encodeURIComponent(code.trim().toUpperCase());
  const res = await fetch(`/api/room/${cleanCode}/state?token=${encodeURIComponent(token)}`);
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || 'Failed to load room state');
  return data.snapshot;
}

export async function submitRemoteTurn(
  code: string,
  token: string,
  payload: {
    turn: number;
    upgrade: number;
    spawn: number;
    acts: Record<string, Action>;
    lock: boolean;
  }
): Promise<{ stale?: boolean; resolved?: boolean; snapshot: RoomSnapshot }> {
  const cleanCode = encodeURIComponent(code.trim().toUpperCase());
  const res = await fetch(`/api/room/${cleanCode}/submit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token, ...payload }),
  });
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || 'Failed to submit turn');
  return data;
}

export async function rematchRemoteRoom(
  code: string,
  token: string,
  options: { swapSeats?: boolean; newSeed?: number | null } = {}
): Promise<{ snapshot: RoomSnapshot }> {
  const cleanCode = encodeURIComponent(code.trim().toUpperCase());
  const res = await fetch(`/api/room/${cleanCode}/rematch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token, ...options }),
  });
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || 'Failed to start rematch');
  return data;
}

export function subscribeRoomEvents(
  code: string,
  token: string,
  onSnapshot: (snap: RoomSnapshot, reason: string) => void,
  onStatus: (connected: boolean) => void
): () => void {
  const cleanCode = encodeURIComponent(code.trim().toUpperCase());
  const es = new EventSource(`/api/room/${cleanCode}/events?token=${encodeURIComponent(token)}`);

  const handler = (reason: string) => (ev: MessageEvent) => {
    try {
      const snap = JSON.parse(ev.data) as RoomSnapshot;
      onStatus(true);
      onSnapshot(snap, reason);
    } catch {}
  };

  for (const name of ['state', 'presence', 'room_update', 'submission', 'turn_resolved', 'rematch']) {
    es.addEventListener(name, handler(name));
  }
  es.onopen = () => onStatus(true);
  es.onerror = () => onStatus(false);

  return () => {
    es.close();
  };
}
