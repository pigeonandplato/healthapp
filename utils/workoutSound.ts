// Timer beeps for the workout player. Phones only allow sound after a tap, so the
// player calls unlockSound() on every button press and reuses one audio context.

let ctx: AudioContext | null = null;
const MUTE_KEY = "workoutTimerMuted";

export function unlockSound(): void {
  try {
    const AudioCtx =
      window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    ctx ??= new AudioCtx();
    if (ctx.state !== "running") void ctx.resume();
  } catch {
    // No audio on this device; the timer still shows and vibrates.
  }
}

export const isTimerMuted = () => localStorage.getItem(MUTE_KEY) === "true";
export const setTimerMuted = (muted: boolean) => localStorage.setItem(MUTE_KEY, String(muted));

/** Two beeps plus a vibration where the phone supports it. */
export function timerAlert(): void {
  if ("vibrate" in navigator) navigator.vibrate([200, 100, 200]);
  if (!ctx || isTimerMuted()) return;
  try {
    [0, 0.25].forEach((delay) => {
      const at = ctx!.currentTime + delay;
      const osc = ctx!.createOscillator();
      const gain = ctx!.createGain();
      osc.frequency.value = 880;
      osc.connect(gain).connect(ctx!.destination);
      gain.gain.setValueAtTime(0.0001, at);
      gain.gain.exponentialRampToValueAtTime(0.4, at + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.18);
      osc.start(at);
      osc.stop(at + 0.2);
    });
  } catch {
    // Ignore: the on-screen timer is the source of truth.
  }
}
