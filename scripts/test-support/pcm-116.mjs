// AP116 M0. Integer-cycle test vectors shared by the browser and Node replays.
// Do not shorten these records. The legacy stride aliases the first pair and
// samples the second at its zero crossings on this exact grid.
export const sampleRateHz = 48000;
export const frames = 8192;

export function stereoControls() {
  const signal = (cycles, wave) => Float32Array.from({ length: frames },
    (_, i) => 0.5 * wave(2 * Math.PI * cycles * i / frames));
  const left = signal(128, Math.cos);  // 750 Hz
  const right = signal(1152, Math.cos);  // 6750 Hz
  const same = signal(512, Math.sin);  // 3000 Hz
  const zero = new Float32Array(frames);
  return {
    independent: [left, right],
    identical: [same, same.slice()],
    leftOnly: [left, zero],
    rightOnly: [zero, left],
    tone: [left, left.slice()],
    inverted: [left, left.map(x => -x)],
    silence: [zero, zero.slice()],
  };
}
