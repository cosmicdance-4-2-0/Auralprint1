import test from "node:test";
import assert from "node:assert/strict";
import { CONFIG } from "../src/js/core/config.js";
import { computeInteriorEdges } from "../src/js/audio/band-bank.js";
import { createSpectrumKernel } from "../src/js/audio/spectrum.js";

const rates = [32000, 44100, 48000, 96000];
const { fftSizes } = CONFIG.limits.audio;
const { distributionModes } = CONFIG.limits.bands;
const sum = a => a.reduce((x, y) => x + y, 0);
function near(a, b, tolerance = 1e-11) {
  assert.ok(Math.abs(a - b) <= tolerance, `${a} vs ${b}`);
}
function edges(mode, fs) {
  const { count, floorHz, ceilingHz } = CONFIG.defaults.bands;
  return [0, ...computeInteriorEdges(mode, count - 2, floorHz, Math.min(ceilingHz, fs / 2)), fs / 2];
}
function signal(n) {
  let seed = 173;
  return Float32Array.from({ length: n }, (_, i) => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed / 2 ** 32 - 0.5 + 0.3 * Math.cos(2 * Math.PI * i * 17.25 / n);
  });
}

test("M3: unnormalized complex bins match a direct DFT at every supported length", () => {
  for (const n of fftSizes) {
    const kernel = createSpectrumKernel(n, 48000);
    const x = signal(n);
    const { real, imag, amplitude, psd } = kernel.transform(x);
    assert.equal(real.length, n / 2 + 1);
    const all = Array.from({ length: real.length }, (_, k) => k);
    for (const k of n <= 512 ? all : [0, 1, 16, 17, 18, n / 4, n / 2 - 1, n / 2]) {
      let r = 0, j = 0;
      for (let i = 0; i < n; i++) {
        const t = 2 * Math.PI * i / n;
        const v = x[i] * (0.42 - 0.5 * Math.cos(t) + 0.08 * Math.cos(2 * t));
        r += v * Math.cos(k * t);
        j -= v * Math.sin(k * t);
      }
      near(Math.hypot(r - real[k], j - imag[k]) / n, 0, 1e-10);
    }
    const oldAmp = amplitude.slice(), oldDensity = psd.slice();
    kernel.transform(x.map(v => 2 * v));
    for (let i = 0; i < real.length; i++) {
      near(amplitude[i], 2 * oldAmp[i]);
      near(psd[i], 4 * oldDensity[i]);
    }
  }
});

test("M3: every band table conserves independently windowed mean square, including endpoints", () => {
  let count = 0;
  for (const fs of rates) for (const n of fftSizes) {
    const plan = createSpectrumKernel(n, fs);
    near(plan.coherentGain, 0.42);
    near(plan.energyGain, 0.3046);
    const data = signal(n);
    const fixtures = [data, new Float32Array(n), new Float32Array(n).fill(0.625),
      data.map((_, i) => i % 2 ? -0.625 : 0.625),
      data.map((_, i) => 0.5 * Math.cos(2 * Math.PI * 7 * i / n)),
      ...[0, n / 2, n - 1].map(pos => data.map((_, i) => i === pos ? 1 : 0))];
    const tables = distributionModes.map(mode => plan.partition(edges(mode, fs)));
    for (const [index, x] of fixtures.entries()) {
      const { amplitude, psd } = plan.transform(x);
      let expected = 0;
      for (let i = 0; i < n; i++) {
        const c = Math.cos(2 * Math.PI * i / n);
        expected += (x[i] * (0.34 - 0.5 * c + 0.16 * c * c)) ** 2;
      }
      expected /= n * 0.3046;
      near(sum(psd) * fs / n, expected);
      for (const t of tables) near(sum(t.integrate(psd)), expected);
      if (index === 1 || index === 5) assert.equal(sum(psd), 0);
      if (index === 2 || index === 3) near(amplitude[index === 2 ? 0 : n / 2], 0.625);
      if (index === 4) near(amplitude[7], 0.5, 1e-7);
    }
    count += tables.length;
  }
  assert.equal(count, 140);
});

test("M3: clipping endpoint cells conserves their mass, including repeated edges", () => {
  const plan = createSpectrumKernel(256, 256);
  const table = plan.partition([0, 0.25, 0.25, 0.5, 1.1, 1.5, 127.5, 127.75, 128, 128]);
  const psd = new Float64Array(129);
  psd[0] = 2; psd[1] = 10; psd[128] = 4;
  const powers = table.integrate(psd);
  [1, 0, 1, 6, 4, 0, 2, 2, 0].forEach((p, i) => near(powers[i], p));
  assert.deepEqual(table.unresolved, [0, 1, 2, 3, 4, 6, 7, 8]);
  assert.throws(() => plan.partition([0, 2, 1, 128]));
  assert.throws(() => plan.transform(new Float32Array(255)));
  assert.throws(() => plan.transform(new Float32Array(256).fill(NaN)));
  assert.throws(() => createSpectrumKernel(257, 44100));
});

test("M3: the M0 pair ranks the stronger tone by power under both assignment rules", () => {
  const n = 8192, fs = 48000;
  const samples = Float32Array.from({ length: n }, (_, i) =>
    0.01 * Math.cos(2 * Math.PI * 48 * i / n) + 0.5 * Math.cos(2 * Math.PI * 1720 * i / n));
  const plan = createSpectrumKernel(n, fs);
  const { psd } = plan.transform(samples);
  const hz = edges("erb", fs);
  const fraction = plan.partition(hz).integrate(psd);
  const center = new Float64Array(hz.length - 1);
  for (let k = 0, i = 0; k < psd.length; k++) {
    const f = k * fs / n;
    while (i + 1 < center.length && hz[i + 1] <= f) i++;
    center[i] += psd[k] * fs / n;
  }
  for (const p of [fraction, center]) {
    near(sum(p), (0.5 ** 2 + 0.01 ** 2) / 2, 1e-8);
    assert.equal(p.indexOf(Math.max(...p)), 210);
    assert.ok(p[210] > 2000 * p[41]);
  }
});
