import test from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { CONFIG } from "../src/js/core/config.js";
import { packetCapacity } from "../src/js/audio/level-probe.js";
import { installCapture, installLevelWorker } from "../src/js/audio/level-pipeline.js";
import { createLevelRun } from "../src/js/audio/level-run.js";
import { createSpectrumKernel } from "../src/js/audio/spectrum.js";
import { createSpectrumRun } from "../src/js/audio/spectrum-run.js";

// Exercise the actual embedded entry points with a manually stepped port
// schedule. Transfer ownership for real so a detached slot cannot pass a test.
function fixture({ packetFrames = 4, poolSize = 2, windowFrames = 4, settings } = {}) {
  const packets = [], returns = [], views = [], faults = [];
  const control = { postMessage: value => faults.push(value), close() {} };
  let Capture;
  const clock = {
    AudioWorkletProcessor: class { constructor() { this.port = control; } },
    registerProcessor: (_, type) => { Capture = type; },
  };
  runInNewContext(`(${installCapture})("test")`, clock);
  const node = new Capture({ processorOptions: { packetFrames } });
  function post(queue) {
    return (data, transfer) => {
      queue.push(structuredClone(data, { transfer }));
      for (const buffer of transfer) assert.equal(buffer.byteLength, 0);
    };
  }
  const pipe = { postMessage: post(packets), close() {} };
  const port = { postMessage: post(returns) };
  const worker = { postMessage: value => views.push(structuredClone(value)) };
  runInNewContext(`(${installLevelWorker})(${createLevelRun},${createSpectrumRun},${createSpectrumKernel})`, { self: worker, Float32Array });
  const profile = { runId: "1", sourceId: "fixture", tap: "pre-volume", configRevision: 0,
    sampleRateHz: 48000, windowFrames, hopFrames: windowFrames };
  control.onmessage({ data: pipe });
  worker.onmessage({ data: { port, profile, packetFrames, poolSize, settings } });
  const recycle = () => pipe.onmessage({ data: returns.shift() });
  recycle();
  function send(frame, values, channels = 2) {
    clock.currentFrame = frame;
    const input = Array.from({ length: channels }, (_, c) => Float32Array.from(values, x => c ? -x : x));
    const original = structuredClone(input);
    const keepAlive = node.process([input]);
    assert.deepEqual(input, original);
    return keepAlive;
  }
  return { send, packets, returns, views, faults, recycle,
    consume: () => port.onmessage({ data: packets.shift() }),
    display: (data = null) => worker.onmessage({ data }),
    stop: () => control.onmessage({ data: null }) };
}

test("M2: a returned buffer cannot replace the partial packet between render quanta", () => {
  const f = fixture();
  f.send(101, [1, 2, 3, 4, 5]);
  f.consume();
  f.recycle(); // Arrives after the first sample of the next packet.
  f.send(106, [6, 7]);
  f.send(108, [8]);
  assert.equal(f.packets[0].startFrame, 105);
  assert.deepEqual([...f.packets[0].samples], [5, 6, 7, 8, -5, -6, -7, -8]);
  f.consume();
  f.display();
  assert.equal(f.views.at(-1).measurement.endFrame, 109);
  assert.equal(f.views.at(-1).measurement.missingFrames, 0);
});

test("M2: a stalled worker drops exact intervals and requires fresh window support", () => {
  const f = fixture({ windowFrames: 8 });
  f.send(100, Array(13).fill(1));
  assert.equal(f.packets.length, 2);
  f.consume(); f.consume(); f.display();
  assert.equal(f.views.at(-1).measurement.C.rms, 0);
  f.recycle(); f.recycle();
  f.send(113, [2, 2, 2, 2]);
  f.consume(); f.display();
  const gap = f.views.at(-1);
  assert.equal(gap.highWater, 2);
  assert.equal(gap.dropped, 5);
  assert.equal(gap.measurement.valid, false);
  assert.equal(gap.measurement.reason, "gap");
  assert.deepEqual(gap.measurement.firstGap, { startFrame: 108, endFrame: 113 });
  f.send(117, [2, 2, 2, 2]);
  f.consume(); f.display();
  const fresh = f.views.at(-1).measurement;
  assert.deepEqual([fresh.startFrame, fresh.endFrame, fresh.missingFrames, fresh.L.rms], [113, 121, 5, 2]);
});

test("M5: retain 300 ms of unreturned audio and count overflow at the exact bound", () => {
  const { packetFrames } = CONFIG.levelProbe;
  for (const rate of [32000, 44100, 48000, 96000]) {
    const poolSize = packetCapacity(CONFIG.levelProbe, rate);
    const f = fixture({ packetFrames, poolSize, windowFrames: packetFrames });
    const capacity = poolSize * packetFrames;
    const block = Array(128).fill(.5);
    const sent = Math.ceil(rate * .3 / block.length) * block.length;
    for (let frame = 0; frame < sent; frame += block.length) f.send(frame, block);
    assert.equal(f.packets.length, Math.floor(sent / packetFrames));
    assert.equal(f.packets.at(-1).dropped, 0);
    for (let frame = sent; frame < capacity + block.length; frame += block.length) f.send(frame, block);
    assert.equal(f.packets.length, poolSize);
    while (f.packets.length) { f.consume(); f.recycle(); f.display(); }
    assert.equal(f.views.at(-1).measurement.endFrame, capacity);
    assert.equal(f.views.at(-1).measurement.missingFrames, 0);
    f.send(capacity + block.length, Array(packetFrames).fill(.25));
    f.consume(); f.display();
    const v = f.views.at(-1);
    assert.equal(v.dropped, block.length);
    assert.deepEqual(v.measurement.firstGap, { startFrame: capacity, endFrame: capacity + block.length });
    assert.equal(v.measurement.missingFrames, block.length);
    assert.equal(v.measurement.L.rms, .25);
  }
});

test("M2: a stalled display coalesces summaries while the worker keeps recycling", () => {
  const f = fixture({ poolSize: 1 });
  for (let i = 0; i < 100; i++) {
    f.send(i * 4, [i, i, i, i], 1);
    f.consume();
    f.recycle();
  }
  assert.equal(f.views.length, 1);
  f.display();
  assert.equal(f.views.length, 2);
  const { measurement, dropped, packets } = f.views[1];
  assert.equal(packets, 100);
  assert.equal(dropped, 0);
  assert.equal(measurement.windows, 100);
  assert.equal(measurement.L, null);
  assert.equal(measurement.C.rms, 99);
});

test("M2: a clock hole discards the partial packet without losing its slot", () => {
  const f = fixture({ poolSize: 1 });
  f.send(0, [1, 1]);
  f.send(2, [], 0);
  f.send(7, [2, 2, 2, 2]);
  f.consume();
  const { measurement, dropped } = f.views[0];
  assert.deepEqual(measurement.firstGap, { startFrame: 0, endFrame: 7 });
  assert.equal(measurement.startFrame, 7);
  assert.equal(measurement.L.rms, 2);
  assert.equal(dropped, 0); // Missing support, distinct from pool starvation.
});

test("M2: stop and unsupported or changing layouts cannot publish a partial downmix", () => {
  for (const [channels, reason] of [[3, "unsupported-layout"], [1, "layout-changed"], [2, null]]) {
    const f = fixture();
    f.send(0, [1, 2]);
    if (!reason) f.stop();
    assert.equal(f.send(2, [3, 4], channels), false);
    assert.deepEqual(f.faults, reason ? [reason] : []);
    assert.equal(f.packets.length, 0);
  }
});

const config = { fftSize: 256, configRevision: 0, referenceHz: 60, smoothingTimeConstant: 0.1,
  edges: [0, 20, 22000, 24000] };

test("M4: a slow display sees only the newest spectrum, including explicit withdrawal", () => {
  const f = fixture({ settings: config, packetFrames: 128, windowFrames: 128, poolSize: 1 });
  function process(start) {
    f.send(start, Array(128).fill(1));
    f.consume();
    f.recycle();
  }
  for (let i = 0; i < 10; i++) process(i * 128);
  assert.equal(f.views.length, 1);
  assert.equal(f.views[0].spectrum, null);
  f.display();
  const { spectrum } = f.views[1];
  assert.equal(spectrum.endFrame, 1280);
  assert.deepEqual(spectrum.winners, []); // The fixture sends exact opposite polarity.
  assert.ok(spectrum.channels.L.powers[0] > 0);
  process(1300);
  f.display();
  assert.equal(f.views.at(-1).spectrum, null);
  process(1428);
  f.display();
  assert.equal(f.views.at(-1).spectrum.startFrame, 1300);
});

test("M4: a level-only update retains the preceding spectrum and an FFT resize retires it", () => {
  const f = fixture({ settings: config, packetFrames: 32, windowFrames: 32 });
  function process(i) {
    f.send(i * 32, Array(32).fill(0.25), 1);
    f.consume();
    f.recycle();
  }
  for (let i = 0; i < 8; i++) { process(i); f.display(); }
  assert.equal(f.views.at(-1).spectrum.endFrame, 256);
  process(8);
  assert.equal(Object.hasOwn(f.views.at(-1), "spectrum"), false);
  f.display({ ...config, fftSize: 512, configRevision: 1 });
  process(9);
  assert.equal(f.views.at(-1).spectrum, null);
  for (let i = 10; i < 25; i++) process(i);
  f.display();
  const { spectrum, measurement } = f.views.at(-1);
  assert.deepEqual([spectrum.startFrame, spectrum.endFrame, spectrum.configRevision], [288, 800, 1]);
  assert.equal(measurement.windows, 25);
  assert.equal(measurement.missingFrames, 0);
});
