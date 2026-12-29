import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { CONFIG } from "../src/js/core/config.js";
import { simulationDeltaSec, visualMotionDeltaSec } from "../src/js/core/timing.js";
import { createAnalysisFrame, updateAnalysisFrame } from "../src/js/audio/analysis-frame.js";

const ready = { engine: "pcm", status: "ready", ready: true, spectrum: { winners: [7] } };
const stale = { engine: "pcm", status: "stale", ready: false };
const lateFFT = { ...ready, spectrum: null, spectrumAgeFrames: 10000 };

// Drive the production loop one refresh at a time. Worker replies can change
// between callbacks. No wall clock sleeps or native capture are needed.
function display() {
  const source = readFileSync(new URL("../src/js/main.js", import.meta.url), "utf8")
    .replace(/^import .*;\r?\n/gm, "").replace(/^main\(\);$/m, "").replace(/^export .*;$/m, "");
  const queue = [], draws = [], camera = [];
  const time = { lastTimestampMs: null, simPaused: false };
  let now = 0, sample, reads = 0;
  const env = vm.createContext({
    CONFIG, state: { time, bands: {} }, runtime: { settings: CONFIG.defaults },
    simulationDeltaSec, visualMotionDeltaSec, createAnalysisFrame, updateAnalysisFrame,
    requestAnimationFrame: fn => queue.push(fn), performance: { now: () => now },
    document: { hidden: false }, resizeCanvasToDisplaySize() {},
    AudioEngine: { sample() { reads++; return sample; } },
    UI: { updateCamera: dt => camera.push(dt), refreshAllUiText() {} },
    Renderer: {}, Scrubber: { draw() {} },
    VisualizerRuntime: {
      update({ dtSec, motionDtSec, nowSec, analysisFrame: f }) {
        draws.push([f.status, f.spectrum.dominantIndex, dtSec, motionDtSec, nowSec]);
      },
      render() {},
    },
  });
  vm.runInContext(source, env);
  queue.push(env.onAnimationFrame);
  function step(ms, next) {
    now = ms;
    sample = next;
    queue.shift()(ms);
    assert.equal(queue.length, 1, "exactly one successor");
  }
  step(1000, ready);
  return { step, time, draws, camera, reads: () => reads, rebase: env.rebaseVisualFrameClock };
}

for (const [name, expired] of [["level", stale], ["spectrum", lateFFT]]) {
  test("M5: a late " + name + " allows a newer reply before emitting particles", () => {
    const d = display();
    d.step(1200, expired);
    d.step(1216, expired);
    assert.equal(d.reads(), 2);
    assert.equal(d.draws.length, 1);
    assert.equal(d.time.lastTimestampMs, 1000);
    d.step(1232, { ...ready, spectrum: { winners: [19] } });
    assert.equal(d.reads(), 3);
    assert.deepEqual(d.draws[1], ["ready", 19, CONFIG.defaults.timing.maxDeltaTimeSec, 0.232, 1.232]);
    assert.deepEqual(d.camera, [0, 0.232]);
  });
}

test("M5: a real stall becomes visible after one retry, with no stale winner", () => {
  const d = display();
  d.step(1200, stale);
  d.step(1216, stale);
  d.step(1232, stale);
  d.step(1248, stale);
  d.step(1264, stale);
  d.step(1280, stale);
  d.step(1296, ready);
  assert.equal(d.reads(), 5);
  assert.deepEqual(d.draws.map(row => row.slice(0, 2)), [
    ["ready", 7], ["stale", null], ["stale", null], ["ready", 7],
  ]);
});

test("M5: a pending repaint cannot cross a visibility reset or restore a retired source", () => {
  const d = display();
  d.step(1200, stale);
  d.rebase();
  d.step(1216, ready);
  d.step(1232, { engine: "pcm", status: "track-muted", ready: false });
  assert.deepEqual(d.draws.slice(1), [["track-muted", null, 0, 0, 1.232]]);
});

test("M5: silence, warmup, actual gaps, source faults and legacy draw immediately", () => {
  const d = display();
  const samples = [
    { ...ready, spectrum: { winners: [] } }, { ...ready, spectrum: null, spectrumAgeFrames: null },
    ...["gap", "non-finite", "waiting", "paused", "track-muted", "worker-error", "ended"]
      .map(status => ({ engine: "pcm", status, ready: false })),
    { engine: "legacy", status: "requested", ready: true },
  ];
  samples.forEach((s, i) => d.step(1016 + i * 16, s));
  assert.deepEqual(d.draws.slice(1).map(row => row[0]), samples.map(s => s.status));
  assert.equal(d.draws[1][1], null);
});
