// Lightweight Web Audio API retro tactile sound effects (no external audio files needed)

class SoundFX {
  private ctx: AudioContext | null = null;
  enabled = true;

  private ensure(): AudioContext | null {
    if (!this.enabled || typeof window === 'undefined') return null;
    if (!this.ctx) {
      const AC = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (AC) this.ctx = new AC();
    }
    if (this.ctx && this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  private tone(freq: number, dur: number, type: OscillatorType = 'triangle', vol = 0.08, slideTo?: number) {
    const ctx = this.ensure();
    if (!ctx) return;
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);
    if (slideTo) osc.frequency.exponentialRampToValueAtTime(Math.max(30, slideTo), now + dur);
    gain.gain.setValueAtTime(vol, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + dur);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + dur);
  }

  click() {
    this.tone(520, 0.045, 'square', 0.04, 680);
  }

  order() {
    this.tone(420, 0.06, 'triangle', 0.06, 560);
  }

  turnResolve() {
    this.tone(330, 0.08, 'triangle', 0.07, 440);
  }

  attack() {
    this.tone(240, 0.11, 'sawtooth', 0.07, 90);
  }

  explosion() {
    this.tone(140, 0.22, 'sawtooth', 0.1, 38);
  }

  deposit() {
    this.tone(587, 0.07, 'sine', 0.07);
    setTimeout(() => this.tone(880, 0.12, 'sine', 0.07), 55);
  }

  warp() {
    this.tone(360, 0.16, 'sine', 0.07, 960);
  }

  scan() {
    this.tone(660, 0.14, 'sine', 0.06, 1120);
  }

  victory() {
    [523, 659, 784, 1046].forEach((f, idx) => {
      setTimeout(() => this.tone(f, 0.18, 'triangle', 0.08), idx * 90);
    });
  }
}

export const sfx = new SoundFX();
