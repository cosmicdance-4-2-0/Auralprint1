import test from "node:test";
import assert from "node:assert/strict";
import { createSpectrumRun } from "../src/js/audio/spectrum-run.js";
import { createSpectrumKernel } from "../src/js/audio/spectrum.js";

const profile = { runId: "test", firstFrame: 0, sampleRateHz: 48000, layout: "stereo" };
const settings = { fftSize: 256, edges: [0, 2000, 24000], configRevision: 0, smoothingTimeConstant: 0.5, referenceHz: 60 };
function run(layout = "stereo") {
  return createSpectrumRun({ ...profile, layout }, settings, createSpectrumKernel);
}
const dc = (n, v) => new Float32Array(n).fill(v);
const total = channel => channel.powers.reduce((a, b) => a + b, 0);

test("M3: window bounds, exact midpoint and amplitude survive arbitrary packet schedules", () => {
  const input = Float32Array.from({ length: 2048 }, (_, i) => Math.sin(i * i / 100) * 1.5);
  const signal = [input, input.map(v => v * 0.5)];
  function replay(pattern) {
    const s = run(), results = new Map();
    let pos = 0, block = 0;
    while (pos < input.length) {
      const end = Math.min(pos + pattern[block++ % pattern.length], input.length);
      const m = s.push(pos, signal.map(plane => plane.subarray(pos, end)));
      if (m) results.set(m.endFrame, structuredClone(m));
      pos = end;
    }
    return results;
  }
  const oracle = replay([1]);
  assert.equal(oracle.size, 29);
  for (const chunks of [[127], [128], [257], [512], [97, 3, 159, 77]]) {
    for (const [end, m] of replay(chunks)) assert.deepEqual(m, oracle.get(end));
  }
  for (const [end, m] of oracle) {
    assert.equal(m.startFrame, end - 256);
    assert.equal(m.endFrame % 64, 0);
    const { L, R, C } = m.channels;
    assert.deepEqual([...L.timeDomain], [...input.slice(end - 256, end)]);
    assert.deepEqual(C.timeDomain, L.timeDomain.map(v => v * 0.75));
    assert.ok(Math.abs(total(C) - total(L) * 0.75 ** 2) < 1e-12);
    assert.equal(total(R), total(L) / 4);
  }
});

test("M3: inversion, hard pans, silence, above-unity, mono and power ties", () => {
  for (const [l, r, mid] of [[1, -1, 0], [2, 0, 1], [0, 2, 1], [0, 0, 0], [2, 2, 2]]) {
    const m = run().push(0, [dc(256, l), dc(256, r)]);
    assert.ok(Math.abs(total(m.channels.C) - mid * mid) < 1e-12);
    assert.ok(m.channels.C.timeDomain.every(v => v === mid));
    assert.deepEqual(m.winners, mid ? [0] : []);
  }
  const s = run("mono");
  s.configure({ ...settings, edges: [0, 12000, 24000], configRevision: 1 });
  const x = dc(256, 0);
  x[128] = 1;
  const m = s.push(0, [x]);
  assert.equal(m.channels.L, null);
  assert.equal(m.channels.R, null);
  assert.deepEqual(m.winners, [0, 1]);
});

test("M3: discard overlap and filter state across a gap, invalid sample or layout break", () => {
  const s = run("mono");
  s.push(0, [dc(256, 1)]);
  assert.equal(s.push(260, [dc(255, 0)]), null);
  const fresh = s.push(515, [dc(1, 0)]);
  assert.equal(fresh.startFrame, 260);
  assert.equal(fresh.channels.C.response[0], 0);
  const bad = dc(300, 1);
  bad[44] = Infinity;
  assert.equal(s.push(516, [bad]), null);
  assert.equal(s.push(816, [dc(1, 1)]).startFrame, 561);
  assert.equal(s.push(817, [dc(256, 1), dc(256, 1)]), null);
  assert.equal(s.push(1073, [dc(256, 1)]).startFrame, 1073);
});

test("M3: an edge change preserves the hop, an FFT resize requires new support", () => {
  const s = run("mono");
  s.push(0, [dc(260, 1)]);
  s.configure({ ...settings, edges: [0, 20, 4000, 24000], configRevision: 1 });
  assert.equal(s.push(260, [dc(59, 1)]), null);
  const m = s.push(319, [dc(1, 1)]);
  assert.equal(m.startFrame, 64);
  assert.equal(m.channels.C.powers.length, 3);
  s.configure({ ...settings, fftSize: 512, configRevision: 2 });
  s.configure({ ...settings, configRevision: 1 });
  assert.equal(s.push(320, [dc(511, 1)]), null);
  const fresh = s.push(831, [dc(1, 1)]);
  assert.equal(fresh.startFrame, 320);
  assert.equal(fresh.configRevision, 2);
});

test("M3: smoothing uses elapsed PCM hops, leaving instantaneous power intact", () => {
  const s = run("mono");
  const first = s.push(0, [dc(256, 2)]).channels.C.response[0];
  const { channels: { C }, hopFrames } = s.push(256, [dc(64, 0)]);
  const keep = settings.smoothingTimeConstant ** (hopFrames * settings.referenceHz / profile.sampleRateHz);
  assert.ok(Math.abs(C.response[0] - (first * keep + Math.sqrt(C.powers[0]) * (1 - keep))) < 1e-12);
  assert.ok(C.response[0] > 1);
});
