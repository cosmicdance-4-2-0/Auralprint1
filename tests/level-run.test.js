import test from "node:test";
import assert from "node:assert/strict";
import { createLevelRun } from "../src/js/audio/level-run.js";
import { frames, sampleRateHz, stereoControls } from "../scripts/test-support/pcm-116.mjs";

const identity = { runId: "run-a", configRevision: 0 };
const profile = {
  ...identity, sourceId: "fixture", tap: "pre-volume", layout: "stereo",
  sampleRateHz, firstFrame: 0, windowFrames: frames, hopFrames: frames,
};
const packet = (startFrame, planes) => ({ ...identity, startFrame, planes });
const pcm = (...values) => Float32Array.of(...values);
const close = (actual, expected, tolerance = 1e-6) => {
  assert.ok(Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance,
    String(actual) + " vs " + expected + " within " + tolerance);
};

test("M1: the M0 full records distinguish spectral aliasing from true channel agreement", () => {
  const { silence, tone, inverted, independent, identical } = stereoControls();
  const run = createLevelRun(profile);
  const rows = [silence, tone, inverted, independent, identical].map((planes, j) =>
    run.push(packet(j * frames, planes)));
  assert.deepEqual(rows.map(row => row.endFrame), [8192, 16384, 24576, 32768, 40960]);
  assert.equal(rows[0].valid, true);
  assert.equal(rows[0].C.crestRatio, null);
  assert.equal(rows[0].correlationLR, null);
  close(rows[1].C.rms, Math.SQRT1_2 / 2);
  close(rows[1].C.crestRatio, Math.SQRT2);
  assert.equal(rows[2].C.rms, 0);
  close(rows[2].meanChannelPower, 0.125);
  assert.equal(rows[2].correlationLR, -1);
  close(rows[3].correlationLR, 0);
  close(rows[3].C.rms, 0.25);
  assert.equal(rows[4].correlationLR, 1);
  assert.equal(rows[4].profile.layout, "stereo");
});

test("M1: reading the left-only record cannot suppress the next right-only Center", () => {
  const { leftOnly, rightOnly } = stereoControls();
  function replay(poll) {
    const run = createLevelRun(profile);
    const first = run.push(packet(0, leftOnly));
    close(first.C.rms, Math.SQRT1_2 / 4);
    assert.equal(first.R.rms, 0);
    if (poll) run.read();
    run.push(packet(frames, rightOnly));
    return run.read();
  }
  const switched = replay(true);
  assert.deepEqual(switched, replay(false));
  assert.equal(switched.startFrame, 8192);
  assert.equal(switched.endFrame, 16384);
  assert.equal(switched.L.rms, 0);
  assert.equal(switched.C.rms, switched.R.rms / 2);
  close(switched.C.rms, 0.17677669);
  assert.equal(switched.correlationLR, null);
  close(switched.meanChannelPower, 0.0625);
});

const small = { ...profile, windowFrames: 4, hopFrames: 2 };
test("M1: mono retains DC, both impulse edges and excursions above unity without stereo claims", () => {
  for (const [plane, peak] of [
    [pcm(2, 0, 0, 0), 2], [pcm(0, 0, 0, -2), 2], [pcm(-1, -1, -1, -1), 1],
  ]) {
    const run = createLevelRun({ ...small, layout: "mono" });
    const result = run.push(packet(0, [plane]));
    assert.deepEqual(result.C, { meanSquare: 1, rms: 1, samplePeak: peak, crestRatio: peak });
    assert.equal(result.meanChannelPower, 1);
    assert.deepEqual([result.L, result.R, result.correlationLR], [null, null, null]);
  }
});

test("M1: unequal gains preserve correlation and remain separate in the level readings", () => {
  const result = createLevelRun(small).push(packet(0, [pcm(1, -1, 1, -1), pcm(2, -2, 2, -2)]));
  assert.equal(result.correlationLR, 1);
  assert.equal(result.L.rms, 1);
  assert.equal(result.R.rms, 2);
  assert.equal(result.C.rms, 1.5);
  assert.equal(result.meanChannelPower, 2.5);
});

test("M1: finite Float32 extremes stay measurable, including a mid below Float32 range", () => {
  const tiny = 2 ** -149, large = (2 - 2 ** -23) * 2 ** 127;
  for (const value of [tiny, large]) {
    const x = pcm(value, 0, 0, 0);
    const run = createLevelRun(small);
    const first = run.push(packet(0, [x, x]));
    assert.equal(first.C.meanSquare, value ** 2 / 4);
    assert.equal(first.C.crestRatio, 2);
    assert.equal(first.correlationLR, 1);
    const pan = run.push(packet(4, [x, new Float32Array(4)]));
    assert.equal(pan.C.rms, value / 4);
  }
  const plane = pcm(large, 0, tiny, tiny, tiny, tiny);
  const quiet = createLevelRun(small).push(packet(0, [plane, plane]));
  assert.equal(quiet.C.rms, tiny);
  assert.equal(quiet.correlationLR, 1);
});

// Independent oracle. Use whole slices, Euclidean norms, and squared distance
// between unit vectors instead of a ring, running sums or a normalized dot.
function verifySlice(result, planes, offset, length) {
  const [l, r] = planes.map(x => Float64Array.from(x.subarray(offset, offset + length)));
  const c = l.map((x, i) => (x + r[i]) / 2);
  const normL = Math.hypot(...l), normR = Math.hypot(...r);
  const distance = Math.hypot(...l.map((x, i) => x / normL - r[i] / normR));
  close(result.correlationLR, 1 - distance ** 2 / 2);
  close(result.meanChannelPower, (normL ** 2 + normR ** 2) / (2 * length));
  for (const [channel, x] of [[result.L, l], [result.R, r], [result.C, c]]) {
    const rms = Math.hypot(...x) / Math.sqrt(length);
    const peak = Math.max(...x.map(Math.abs));
    close(channel.meanSquare, rms ** 2);
    close(channel.rms, rms);
    assert.equal(channel.samplePeak, peak);
    close(channel.crestRatio, peak / rms);
  }
}

// Trial policy only. Keep the frames on the sample grid, including beyond
// a 32-bit frame counter. Non-integral cycles prevent a shortcut via tone RMS.
for (const rate of [32000, 44100, 48000, 96000]) {
  test("M1: 20 ms levels and 10 ms hops survive packet splits and paint schedules at " + rate, () => {
    const hop = Math.round(rate * 0.01), size = Math.round(rate * 0.02);
    const start = 2 ** 32 + 73;
    const settings = { ...profile, sampleRateHz: rate, firstFrame: start, windowFrames: size, hopFrames: hop };
    const length = 25 * hop + 1;
    const planes = [
      Float32Array.from({ length }, (_, i) => Math.cos(2 * Math.PI * 751 * i / rate) + 0.125),
      Float32Array.from({ length }, (_, i) => 1.6 * Math.sin(2 * Math.PI * 837 * i / rate)),
    ];
    function replay(splits, fps, stall = false) {
      const run = createLevelRun(settings);
      const trace = [];
      let nextPaint = 1, block = 0;
      for (let i = 0; i < length;) {
        const end = Math.min(i + splits[block++ % splits.length], length);
        // Each split is shorter than a hop. Capture every window from push,
        // independently of the display reads, including the no-display case.
        const row = run.push(packet(start + i, planes.map(x => x.subarray(i, end))));
        if (row.valid && row.windows !== trace.length) trace.push(row);
        while (nextPaint * rate <= end * fps) {
          if (!stall || end < 4 * hop || end >= 20 * hop) assert.strictEqual(run.read(), row);
          nextPaint++;
        }
        i = end;
      }
      return trace;
    }
    const reference = replay([128], 0);
    assert.equal(reference.length, 24);
    reference.forEach((row, i) => {
      assert.equal(row.windows, i + 1);
      assert.equal(row.startFrame, start + i * hop);
      assert.equal(row.endFrame, row.startFrame + size);
      assert.deepEqual(row.profile, { ...settings, method: "rectangular-pcm" });
      verifySlice(row, planes, i * hop, size);
    });
    for (const splits of [[1], [127], [128], [257], [311, 1, 47, 256, 19]]) {
      for (const fps of [0, 30, 60, 144]) assert.deepEqual(replay(splits, fps), reference);
      assert.deepEqual(replay(splits, 144, true), reference);
    }
    const whole = createLevelRun(settings).push(packet(start, planes));
    assert.deepEqual(whole, reference.at(-1));
  });
}

test("M1: caller reuse, attempted edits and later pushes leave published values intact", () => {
  const settings = { ...small };
  const run = createLevelRun(settings);
  const first = pcm(1, 1);
  assert.equal(run.push(packet(0, [first, first])).reason, "warming-up");
  first.fill(0);
  settings.tap = "changed";
  const result = run.push(packet(2, [first, first]));
  assert.equal(result.profile.tap, small.tap);
  assert.equal(result.C.meanSquare, 0.5);
  for (const object of [result, result.profile, result.L, result.R, result.C]) assert.ok(Object.isFrozen(object));
  assert.throws(() => { result.C.rms = 3; }, TypeError);
  run.push(packet(4, [first, first]));
  assert.equal(result.C.meanSquare, 0.5);
  assert.equal(run.read().C.rms, 0);
});

test("M1: gaps end support immediately, even when the next packet also completes a window", () => {
  const run = createLevelRun(small);
  const ones = n => new Float32Array(n).fill(1);
  const send = (start, n) => run.push(packet(start, [ones(n), ones(n)]));
  assert.equal(send(0, 5).windows, 1);
  const gap = send(7, 3);
  assert.equal(gap.valid, false);
  assert.equal(gap.reason, "gap");
  assert.deepEqual(gap.lastBreak, { reason: "gap", startFrame: 5, endFrame: 7, planeCount: null });
  assert.ok(Object.isFrozen(gap.lastBreak));
  const recovered = send(10, 1);
  assert.deepEqual([recovered.startFrame, recovered.endFrame, recovered.windows], [7, 11, 2]);
  assert.equal(recovered.missingFrames, 2);
  const second = send(19, 6);
  assert.equal(second.valid, true);
  assert.deepEqual([second.startFrame, second.endFrame, second.windows], [21, 25, 4]);
  assert.equal(second.missingFrames, 10);
  assert.equal(second.lastBreak.startFrame, 11);
  assert.equal(second.lastBreak.endFrame, 19);
});

test("M1: a bad sample and recovery in the same packet cannot erase missing coverage", () => {
  const run = createLevelRun(small);
  const x = pcm(1, 1);
  run.push(packet(0, [x, x]));
  const damaged = pcm(NaN, 0, 0, 0, 0);
  const row = run.push(packet(5, [damaged, damaged]));
  assert.equal(row.valid, true);
  assert.deepEqual([row.startFrame, row.endFrame, row.missingFrames, row.invalidFrames], [6, 10, 3, 1]);
  assert.equal(row.lastBreak.reason, "non-finite");
  assert.deepEqual(row.firstGap, { startFrame: 2, endFrame: 5 });
  assert.ok(Object.isFrozen(row.firstGap));
  const next = run.push(packet(12, [x, x]));
  assert.equal(next.missingFrames, 5);
  assert.strictEqual(next.firstGap, row.firstGap);
});

test("M1: invalid samples break both channels at the same frame across all partitions", () => {
  const data = [pcm(1, 1, 1, 1, NaN, 1, 1, 1, 0, 0, 0), pcm(1, 1, 1, 1, 1, Infinity, -Infinity, 1, 0, 0, 0)];
  const run = createLevelRun(small);
  let result;
  for (let i = 0; i < data[0].length; i++) {
    result = run.push(packet(i, data.map(x => x.subarray(i, i + 1))));
    if (i >= 4 && i < 10) {
      assert.equal(result.valid, false);
      assert.equal(result.reason, "non-finite");
      assert.equal(result.C, undefined);
    }
  }
  assert.deepEqual(result, createLevelRun(small).push(packet(0, data)));
  assert.deepEqual([result.startFrame, result.endFrame, result.windows], [7, 11, 2]);
  assert.equal(result.invalidFrames, 3);
  assert.equal(result.missingFrames, 0);
  assert.deepEqual(result.lastBreak, { reason: "non-finite", startFrame: 4, endFrame: 7, planeCount: 2 });
  assert.equal(result.C.rms, 0.5);
});

test("M1: layout needs source evidence, mismatches clear overlap, no implicit downmix", () => {
  const x = pcm(0, 0, 0, 0);
  const run = createLevelRun(small);
  run.push(packet(0, [x, x]));
  const mismatch = run.push(packet(4, [x]));
  assert.equal(mismatch.reason, "layout-mismatch");
  assert.equal(mismatch.valid, false);
  assert.equal(mismatch.invalidFrames, 4);
  assert.equal(run.push(packet(8, [pcm(0, 0), pcm(0, 0)])).valid, false);
  assert.equal(run.push(packet(10, [pcm(0, 0), pcm(0, 0)])).startFrame, 8);
  for (const planes of [[x], [x, x], [x, x, x]]) {
    const unknown = createLevelRun({ ...small, layout: "unknown" }).push(packet(0, planes));
    assert.equal(unknown.reason, "unknown-layout");
    assert.equal(unknown.lastBreak.planeCount, planes.length);
    assert.equal(unknown.C, undefined);
    assert.equal(unknown.valid, false);
  }
});

test("M1: a delayed source or configuration cannot advance the current run", () => {
  const x = pcm(1, 1, 1, 1);
  const old = createLevelRun(small);
  const pending = old.push(packet(0, [x, x]));
  const fresh = createLevelRun({ ...small, sourceId: "replacement", runId: "run-b", configRevision: 1 });
  const replacement = { ...packet(0, [pcm(0, 0, 0, 0), x]), runId: "run-b", configRevision: 1 };
  const initial = fresh.read();
  assert.notEqual(pending.profile.runId, initial.profile.runId);
  assert.throws(() => fresh.push({ ...replacement, runId: identity.runId }), RangeError);
  assert.throws(() => fresh.push({ ...replacement, configRevision: 0 }), RangeError);
  assert.strictEqual(fresh.read(), initial);
  const valid = fresh.push(replacement);
  assert.equal(valid.C.rms, 0.5);
  assert.equal(valid.profile.sourceId, "replacement");
  assert.throws(() => fresh.push(replacement), RangeError);
  assert.strictEqual(fresh.read(), valid);
});

test("M1: reject malformed positions and planes atomically, never synthesize silence", () => {
  for (const fields of [
    { firstFrame: -1 }, { firstFrame: Number.MAX_SAFE_INTEGER }, { configRevision: 0.1 },
    { layout: "5.1" }, { sourceId: "" }, { runId: null }, { tap: " " },
    { windowFrames: 0 }, { hopFrames: 0 }, { hopFrames: 5 }, { windowFrames: 4.5 },
    { sampleRateHz: NaN }, { sampleRateHz: 0 }, { sampleRateHz: Infinity },
  ]) assert.throws(() => createLevelRun({ ...small, ...fields }));
  const run = createLevelRun(small);
  const x = pcm(1, 1);
  const partial = run.push(packet(0, [x, x]));
  for (const bad of [
    packet(2, []), packet(2, [pcm(), pcm()]), packet(2, [x, pcm(2)]), packet(2, [x, new Float64Array(2)]),
    packet(1, [x, x]), packet(2.5, [x, x]), packet(Number.MAX_SAFE_INTEGER, [x, x]),
  ]) {
    assert.throws(() => run.push(bad));
    assert.strictEqual(run.read(), partial);
  }
  assert.equal(run.push(packet(2, [x, x])).C.rms, 1);
});
