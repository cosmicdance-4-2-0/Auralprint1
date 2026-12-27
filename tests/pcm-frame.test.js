import test from "node:test";
import assert from "node:assert/strict";
import { createAnalysisFrame, updateAnalysisFrame } from "../src/js/audio/analysis-frame.js";
import { selectOrbAnalysis } from "../src/js/render/visualizer-runtime.js";
import { ColorPolicy } from "../src/js/render/color-policy.js";

function view() {
  const state = {
    channels: { L: { energies01: [0, 0] }, R: { energies01: [0, 0] }, C: { energies01: [0, 0] } },
    lowHz: [0, 1000], highHz: [1000, Infinity],
  };
  const level = { rms: 0.125, energy01: 0.25 };
  const sample = {
    engine: "pcm", ready: true, status: "ready", measurement: { profile: { layout: "stereo" } },
    bands: { L: level, R: level, C: level },
  };
  const frame = createAnalysisFrame();
  return { sample, state, read: () => updateAnalysisFrame(frame, sample, state) };
}

test("M4: the first level drives untargeted Orbs without inventing local or global dominance", () => {
  const { read } = view();
  const frame = read();
  assert.equal(frame.ready, true);
  assert.equal(frame.spectrum.ready, false);
  assert.equal(frame.spectrum.dominantIndex, null);
  const untargeted = selectOrbAnalysis({ chanId: "R", bandIds: [] }, frame);
  assert.equal(untargeted.band.energy01, 0.25);
  assert.equal(untargeted.energyOverride01, null);
  const targeted = selectOrbAnalysis({ chanId: "R", bandIds: [1, 0] }, frame);
  assert.equal(targeted.energyOverride01, 0);
  assert.equal(targeted.selectedDominantBandIndex, null);
});

test("M4: targeted response averages visual values but ranks raw local power", () => {
  const { sample, state, read } = view();
  const L = { powers: [0.001, 0.1] }, C = { powers: [0.1, 0.001] };
  sample.spectrum = { channels: { L, C, R: L }, winners: [0] };
  state.channels.L.energies01 = [0.875, 0.125]; // A decaying band still looks brighter.
  const frame = read();
  const orb = { chanId: "L", bandIds: [0, 1] };
  const local = selectOrbAnalysis(orb, frame);
  assert.equal(local.selectedDominantBandIndex, 1);
  assert.equal(local.energyOverride01, 0.5);
  assert.equal(frame.spectrum.dominantIndex, 0);
  assert.deepEqual(ColorPolicy.pickParticleColorRgb01(0, { ...orb, colorSource: "dominant" },
    frame.spectrum.dominantIndex, local.selectedDominantBandIndex), ColorPolicy.bandRgb01(0));
  assert.equal(frame.spectrum.energies01, frame.channels.C.bandEnergies01);
  sample.spectrum = { channels: { L: null, R: null, C }, winners: [0] };
  sample.measurement.profile.layout = "mono";
  assert.equal(selectOrbAnalysis(orb, read()).selectedDominantBandIndex, 0);
  sample.spectrum = null;
  sample.ready = false;
  sample.measurement = null;
  sample.status = "stale";
  read();
  assert.equal(frame.spectrum.dominantIndex, null);
  assert.equal(frame.spectrum.ready, false);
  assert.equal(frame.measurement, null);
  assert.equal(frame.channels.C.waveform, null);
});
