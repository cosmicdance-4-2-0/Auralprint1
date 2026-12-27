// AP116 M0. Run with node scripts/validate-116-math.mjs and Playwright Chromium.
// Characterize the legacy path at 75e2634, including known defects. These are
// compatibility witnesses only. A corrected engine has separate acceptance tests.
import assert from "node:assert/strict";
import { chromium } from "playwright";

const browser = await chromium.launch({ executablePath: process.env.AP_CHROMIUM_PATH });
try {
  const page = await browser.newPage();
  const origin = "http://127.0.0.1";
  await page.route("**/*", route => {
    const { origin: host, pathname } = new URL(route.request().url());
    if (host !== origin) return route.abort();
    if (pathname === "/") return route.fulfill({ contentType: "text/html", body: "<!doctype html>" });
    if (!/^\/src\/js\/[a-z0-9/-]+\.js$/.test(pathname) && pathname !== "/scripts/test-support/pcm-116.mjs") {
      return route.abort();
    }
    return route.fulfill({ path: import.meta.dirname + "/.." + pathname, contentType: "text/javascript" });
  });
  await page.goto(origin + "?ap116Engine=legacy");

  const evidence = await page.evaluate(async () => {
    const { frames, sampleRateHz, stereoControls } = await import("/scripts/test-support/pcm-116.mjs");
    const { CONFIG } = await import("/src/js/core/config.js");
    const { preferences, runtime, resolveSettings } = await import("/src/js/core/preferences.js");
    const { state } = await import("/src/js/core/state.js");
    const { BandBankController } = await import("/src/js/audio/band-bank-controller.js");
    const { createAnalysisFrame, updateAnalysisFrame } = await import("/src/js/audio/analysis-frame.js");
    const { selectOrbAnalysis } = await import("/src/js/render/visualizer-runtime.js");
    const { Orb } = await import("/src/js/render/orb.js");

    const controls = stereoControls();
    const lowBin = 48, highBin = 1720; // 281.25 and 10078.125 Hz
    let run = 0;
    // Only substitute the input and clock. Exercise the actual native analyzers,
    // gain changes, production reducer and visualizer selections at exact stops.
    async function render(pairs, { skip = -1, inspect, timings } = {}) {
      const n = pairs[0][0].length;
      preferences.audio.fftSize = n;
      resolveSettings();
      BandBankController.syncFromSettings();
      BandBankController.onAudioContextKnown(sampleRateHz);
      BandBankController.rebuildNow();
      const ctx = new OfflineAudioContext(2, n * pairs.length + 1, sampleRateHz);
      const input = ctx.createBufferSource();
      input.buffer = ctx.createBuffer(2, ctx.length, sampleRateHz);
      pairs.forEach((pair, j) => pair.forEach((plane, c) => input.buffer.copyToChannel(plane, c, j * n)));
      const { AudioEngine } = await import("/src/js/audio/audio-engine.js?run=" + ++run);
      const original = window.AudioContext;
      window.AudioContext = class {
        sampleRate = sampleRateHz;
        state = "running";
        createMediaStreamSource() { return input; }
        createGain() { return ctx.createGain(); }
        createAnalyser() { return ctx.createAnalyser(); }
        createChannelSplitter(count) { return ctx.createChannelSplitter(count); }
      };
      try {
        await AudioEngine.attachMediaStreamSource({}, { monitorOutput: false });
        input.start();
        const stops = pairs.map((_, j) => ctx.suspend((j + 1) * n / sampleRateHz));
        const done = ctx.startRendering();
        const frame = createAnalysisFrame();
        const rows = [];
        for (const [j, stop] of stops.entries()) {
          await stop;
          const end = Math.round(ctx.currentTime * sampleRateHz);
          if (end !== (j + 1) * n) throw Error("Incorrect offline suspension at " + end);
          if (j !== skip) {
            const start = performance.now();
            const sample = AudioEngine.sample();
            updateAnalysisFrame(frame, sample, state.bands);
            if (timings) timings.push(performance.now() - start);
            if (!frame.ready) throw Error("No legacy observation");
            const { L, R, C } = frame.channels;
            for (let i = 0; i < n; i++) {
              if (L.waveform[i] !== pairs[j][0][i] || R.waveform[i] !== pairs[j][1][i]) {
                throw Error("Unaligned PCM at " + (j * n + i));
              }
            }
            rows.push({ end, center: C.rms, ...inspect?.(sample, frame) });
          }
          await ctx.resume();
        }
        await done;
        return rows;
      } finally {
        window.AudioContext = original;
        AudioEngine.unload();
      }
    }

    // Full-rate reference on the actual tap, independent of the detector stride.
    function reference(frame) {
      const { L, R } = frame.channels;
      if (!L.rms || !R.rms) return null;
      const dot = L.waveform.reduce((sum, x, i) => sum + x * R.waveform[i], 0);
      return dot / (frames * L.rms * R.rms);
    }
    const [silent, tone, inverted, independent, identical] = await render(
      [controls.silence, controls.tone, controls.inverted, controls.independent, controls.identical],
      { inspect: (s, f) => ({
        monoLike: f.monoLike, correlation: s.debug.corrLR, fullRate: reference(f),
        winner: f.spectrum.dominantName, maximum: Math.max(...f.spectrum.energies01),
      }) },
    );
    const switchSides = [controls.leftOnly, controls.rightOnly, controls.rightOnly];
    const inspectOrbs = (_, f) => ({
      radii: runtime.settings.orbs.map(def => {
        const orb = new Orb(def);
        const { band, energyOverride01 } = selectOrbAnalysis(orb, f);
        orb.step(0, 0, band, energyOverride01, f.spectrum.dominantIndex);
        return orb.baseRadiusUnits;
      }),
    });
    const polled = (await render(switchSides, { inspect: inspectOrbs }))[1];
    const skipped = (await render(switchSides, { skip: 0, inspect: inspectOrbs }))[0];
    const decay = [controls.tone, controls.silence, controls.silence];
    const decayAtEnd = async skip => (await render(decay, {
      skip, inspect: s => ({ db: s.bands.C.freqDb[128] }),
    })).at(-1);
    const every = await decayAtEnd(-1), sparse = await decayAtEnd(1);

    async function tones(low, high) {
      const wave = Float32Array.from({ length: frames }, (_, i) =>
        low * Math.cos(2 * Math.PI * lowBin * i / frames) +
        high * Math.cos(2 * Math.PI * highBin * i / frames));
      // Ten reads settle the legacy smoothing. Compare the actual Orb target
      // scores with the known mean squares of these orthogonal coherent tones.
      return (await render(Array(10).fill([wave, wave]), { inspect: (s, f) => {
        const at = bin => f.spectrum.lowHz.findIndex((lo, i) =>
          lo <= bin * sampleRateHz / frames && bin * sampleRateHz / frames < f.spectrum.highHz[i]);
        const a = at(lowBin), b = at(highBin);
        const score = (...bandIds) => selectOrbAnalysis({ chanId: "C", bandIds }, f).energyOverride01;
        return {
          ids: [a, b], winner: f.spectrum.dominantIndex, low: score(a), high: score(b),
          combined: score(a, b), lowDb: s.bands.C.freqDb[lowBin],
        };
      } })).at(-1);
    }
    const pair = await tones(0.01, 0.5), half = await tones(0.5, 0), unity = await tones(1, 0);
    const invalid = updateAnalysisFrame(createAnalysisFrame(),
      { ready: true, bands: { C: { rms: NaN, timeDomain: Float32Array.of(NaN) } } }, state.bands);
    const impulses = [];
    for (const n of CONFIG.limits.audio.fftSizes) {
      const pulse = new Float32Array(n);
      pulse[n / 2] = 1;
      impulses.push((await render([[pulse, pulse]]))[0]);
    }
    // Diagnostic only. Time one sample + frame update per fresh quantum range.
    // Excludes rendering, source setup, suspension and independent PCM checks.
    const timings = [];
    const warmup = 16, count = 128;
    await render(Array(warmup + count).fill(controls.independent), { timings });
    const ms = timings.slice(warmup).sort((a, b) => a - b);
    const percentile = p => ms[Math.ceil(p * count) - 1];
    return {
      sampleRateHz, frames, silent, tone, inverted, independent, identical, polled, skipped, every, sparse,
      pair, half, unity, impulses, invalid: [invalid.ready, invalid.channels.C.rms],
      sampleAndFrameMs: { warmup, count, median: percentile(0.5), p95: percentile(0.95),
        p99: percentile(0.99), max: ms.at(-1), total: ms.reduce((a, b) => a + b) },
    };
  });

  console.log(JSON.stringify({ browser: browser.version(), ...evidence }, null, 2));
  const { frames, sampleRateHz, silent, tone, inverted, independent, identical, polled, skipped,
    every, sparse, pair, half, unity, impulses, invalid } = evidence;
  const close = (actual, expected, tolerance = 1e-6) =>
    assert.ok(Math.abs(actual - expected) <= tolerance, actual + " vs " + expected);
  assert.equal(frames, 8192);
  assert.equal(sampleRateHz, 48000);
  assert.equal(silent.maximum, 0);
  assert.equal(silent.winner, "Eternal Core");
  assert.deepEqual(invalid, [true, 0]);
  close(tone.center, Math.SQRT1_2 / 2);
  close(inverted.center, 0);
  close(inverted.fullRate, -1);
  assert.equal(independent.end, 4 * frames);
  assert.equal(identical.end, 5 * frames);
  assert.equal(independent.monoLike, true);
  close(independent.correlation, 1);
  close(independent.fullRate, 0);
  assert.equal(identical.monoLike, false);
  close(identical.correlation, 0);
  close(identical.fullRate, 1);
  assert.equal(polled.end, 2 * frames);
  assert.equal(skipped.end, polled.end);
  close(polled.center, 0);
  close(skipped.center, Math.SQRT1_2 / 4);
  assert.deepEqual(polled.radii, skipped.radii);
  assert.equal(polled.radii.length, 2);
  close(polled.radii[0], 10 + 790 * Math.SQRT1_2 / 2, 1e-5);
  close(polled.radii[1], 10);
  assert.equal(every.end, sparse.end);
  close(every.center, 0);
  close(sparse.center, 0);
  close(sparse.db - every.db, 20, 0.01);
  assert.deepEqual(pair.ids, [41, 210]);
  assert.equal(pair.winner, pair.ids[0]);
  close(pair.center ** 2, (0.01 ** 2 + 0.5 ** 2) / 2);
  close(pair.low, 0.620575, 1e-5);
  close(pair.high, 1 / 7);
  close(pair.combined, (pair.low + pair.high) / 2);
  close(half.low, 1);
  close(unity.low, 1);
  close(unity.lowDb - half.lowDb, 20 * Math.log10(2), 0.01);
  assert.equal(impulses.length, 7);
  for (const { end, center } of impulses) close(center, 1 / Math.sqrt(end));
} finally {
  await browser.close();
}
