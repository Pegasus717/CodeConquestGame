export interface BotTurnResult {
  commandLine: string; // "<turn>;cmd;cmd..." or "cmd;cmd..."
  thinkMs: number;
  stderr?: string[];
  timedOut?: boolean;
  eliminatedReason?: string;
}

export interface BotDriver {
  id: string;
  name: string;
  init(initText: string, playerIndex: number, timeoutMs: number): Promise<{ ok: boolean; error?: string; stderr?: string[] }>;
  decide(frameText: string, turn: number, timeoutMs: number): Promise<BotTurnResult>;
  dispose(): void;
}
