// AP116 M2/M4. After npm run build, run node scripts/validate-116-levels.mjs.
// Exercise the real portable file offline and the hosted bundle on loopback.
// No native capture prompts. The stall is injected into the test worker only.
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { installCapture } from "../src/js/audio/level-pipeline.js";
import { packetCapacity } from "../src/js/audio/level-probe.js";
import { CONFIG } from "../src/js/core/config.js";

const root = resolve(import.meta.dirname, "..");
const version = readFileSync(resolve(root, "version"), "utf8").trim().slice(1);
const portable = pathToFileURL(resolve(root, "dist/auralprint_" + version + ".html")).href;
const hosted = "http://127.0.0.1/";
const flag = "?" + CONFIG.levelProbe.queryKey + "=1";
const browser = await chromium.launch({ executablePath: process.env.AP_CHROMIUM_PATH,
  args: ["--autoplay-policy=no-user-gesture-required", "--mute-audio"] });
const report = { browser: browser.version(), editions: [], errors: [] };

function wave(name, rate, values, floating = false, seconds = 20) {
  const channels = values.length;
  const bytes = floating ? 4 : 2;
  const size = rate * seconds * channels * bytes;
  const b = Buffer.alloc(44 + size);
  b.write("RIFF"); b.writeUInt32LE(36 + size, 4); b.write("WAVEfmt ", 8); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(floating ? 3 : 1, 20); b.writeUInt16LE(channels, 22); b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * bytes * channels, 28); b.writeUInt16LE(bytes * channels, 32);
  b.writeUInt16LE(bytes * 8, 34); b.write("data", 36); b.writeUInt32LE(size, 40);
  values.forEach((v, i) => floating ? b.writeFloatLE(v, 44 + i * bytes) : b.writeInt16LE(v, 44 + i * bytes));
  b.fill(b.subarray(44, 44 + channels * bytes), 44);
  return { name, mimeType: "audio/wav", buffer: b };
}

async function open(url, enabled = true) {
  const page = await browser.newPage({ offline: url === portable });
  page.setDefaultTimeout(12000);
  page.on("pageerror", error => report.errors.push(error.message));
  if (url === hosted) {
    // Only fulfill local build assets. Use a trustworthy loopback origin.
    await page.route("**/*", route => {
      const u = new URL(route.request().url());
      if (u.origin !== new URL(hosted).origin) return route.abort();
      if (u.pathname === "/source") return route.fulfill({ contentType: "text/html", body: "<!doctype html>" });
      if (/^\/src\/js\/[a-z0-9/-]+\.js$/.test(u.pathname)) {
        return route.fulfill({ path: root + u.pathname, contentType: "text/javascript" });
      }
      return route.fulfill({ path: root + "/dist/hosted" + (u.pathname === "/" ? "/index.html" : u.pathname) });
    });
  }
  await page.goto(url + (enabled ? flag : ""));
  return page;
}

async function verifyShutdown(page) {
  // terminate() and the browser notifying the test runner are asynchronous.
  const signal = AbortSignal.timeout(3000);
  await Promise.all(page.workers().map(worker => once(worker, "close", { signal })));
  assert.equal(page.workers().length, 0);
}

async function ready(page, oldId = null) {
  const snapshot = await page.waitForFunction(old => {
    const v = window.ap116Levels;
    return v.status === "ready" && v.measurement.profile.runId !== old && v.measurement.windows > 3 && v;
  }, oldId);
  try { return await snapshot.jsonValue(); }
  finally { await snapshot.dispose(); }
}

async function exercise(url) {
  const page = await open(url);
  const label = url === hosted ? "hosted" : "portable-offline";
  const rate = await page.evaluate(async () => {
    const ctx = new AudioContext();
    await ctx.close();
    return ctx.sampleRate;
  });
  const button = id => page.evaluate(id => document.getElementById(id).click(), id);
  try {
    await page.setInputFiles("#fileInput", [
      wave("stereo.wav", rate, [-16384, -8192]), wave("mono.wav", rate, [-4096]),
    ]);
    const initial = await ready(page);
    const poolSize = packetCapacity(CONFIG.levelProbe, rate);
    const m = initial.measurement;
    assert.equal(m.profile.layout, "stereo");
    assert.equal(m.profile.sampleRateHz, rate);
    assert.equal(m.endFrame - m.startFrame, Math.round(rate * CONFIG.levelProbe.windowMs / 1000));
    assert.equal(m.L.rms, 0.5);
    assert.equal(m.R.rms, 0.25);
    assert.equal(m.C.rms, 0.375);
    assert.equal(m.correlationLR, 1);
    await button("chkMute");
    await page.evaluate(() => window.dispatchEvent(new KeyboardEvent("keydown", { code: "Space" })));
    const normal = await page.evaluate(async runId => {
      const ages = [];
      let v;
      for (let i = 0; i < 48; i++) {
        await new Promise(resolve => requestAnimationFrame(resolve));
        v = window.ap116Levels;
        if (v.status !== "ready" || v.measurement.profile.runId !== runId || v.measurement.C.rms !== 0.375) {
          throw Error("Mute affected capture or coverage lost: " + JSON.stringify(v));
        }
        ages.push(1000 * v.ageFrames / v.measurement.profile.sampleRateHz);
      }
      ages.sort((a, b) => a - b);
      const q = p => Number(ages[Math.ceil(p * ages.length) - 1].toFixed(2));
      return { packets: v.packets, dropped: v.dropped, missing: v.measurement.missingFrames,
        highWater: v.highWater, ageMs: { median: q(0.5), p95: q(0.95), p99: q(0.99), max: q(1) } };
    }, m.profile.runId);
    assert.ok(normal.packets > poolSize);
    assert.equal(normal.dropped, 0, label + " lost capture buffers " + JSON.stringify(normal));
    assert.equal(normal.missing, 0, label + " lost PCM coverage " + JSON.stringify(normal));
    assert.equal(page.workers().length, 1);

    const before = await page.evaluate(() => +document.querySelector("#scrubberCanvas").getAttribute("aria-valuenow"));
    const stall = page.workers()[0].evaluate(() => {
      const end = performance.now() + 500;
      while (performance.now() < end) { /* deliberately withhold buffer returns */ }
    });
    await page.waitForFunction(() => window.ap116Levels.status === "stale" && window.ap116Levels.measurement === null);
    await page.waitForFunction(t => window.ap116Levels.status === "stale" &&
      +document.querySelector("#scrubberCanvas").getAttribute("aria-valuenow") > t, before);
    await stall;
    await page.waitForFunction(() => {
      const v = window.ap116Levels;
      return v.status === "ready" && v.dropped > 0 && v.measurement.missingFrames === v.dropped;
    });
    const recovered = await ready(page);
    assert.equal(recovered.measurement.profile.runId, m.profile.runId);
    assert.equal(recovered.highWater, poolSize);
    assert.ok(recovered.measurement.startFrame >= recovered.measurement.firstGap.endFrame);
    await page.waitForFunction(t => +document.querySelector("#scrubberCanvas").getAttribute("aria-valuenow") > t, before);
    await button("chkMute");

    const clearedOnSeek = await page.evaluate(() => {
      const slider = document.querySelector("#scrubberCanvas");
      slider.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      return window.ap116Levels.measurement === null;
    });
    assert.ok(clearedOnSeek);
    const sought = await ready(page, m.profile.runId);
    assert.equal(sought.measurement.profile.sourceId, m.profile.sourceId);
    assert.equal(sought.measurement.missingFrames, 0);
    await button("btnPlay");
    await page.waitForFunction(() => window.ap116Levels.status === "paused" && !window.ap116Levels.measurement);
    await button("btnPlay");
    const resumed = await ready(page, sought.measurement.profile.runId);
    await button("btnNext");
    const next = await ready(page, resumed.measurement.profile.runId);
    assert.notEqual(next.measurement.profile.sourceId, m.profile.sourceId);
    assert.equal(next.measurement.profile.layout, "mono");
    assert.equal(next.measurement.L, null);
    assert.equal(next.measurement.C.rms, 0.125);
    await button("btnStop");
    await page.waitForFunction(() => window.ap116Levels.status === "paused");
    await button("btnPlay");
    await ready(page, next.measurement.profile.runId);
    await page.evaluate(() => document.querySelector("#scrubberCanvas").dispatchEvent(
      new KeyboardEvent("keydown", { key: "End", bubbles: true })));
    await page.waitForFunction(() => window.ap116Levels.status === "ended" && !window.ap116Levels.measurement);
    await button("btnClearQueue");
    await page.waitForFunction(() => window.ap116Levels.status === "idle" && !window.ap116Levels.measurement);
    await verifyShutdown(page);
    report.editions.push({ label, rate, normal, forcedDropFrames: recovered.dropped, workersAfterClear: 0 });
  } finally {
    await page.close();
  }
}

// Use generated MediaStreams at the existing permission seam. Verify track
// ownership with real nodes without requesting a physical input device.
async function sourceOwnership() {
  const page = await open(hosted);
  try {
    await page.goto(hosted + "source" + flag);
    const result = await page.evaluate(async () => {
      const { AudioEngine: engine } = await import("/src/js/audio/audio-engine.js");
      const { createInputSourceManager } = await import("/src/js/audio/input-source-manager.js");
      const { resolveSettings } = await import("/src/js/core/preferences.js");
      resolveSettings();
      const ctx = new AudioContext();
      const tone = new ConstantSourceNode(ctx, { offset: -0.25 });
      let stream;
      function generate() {
        const destination = ctx.createMediaStreamDestination();
        tone.connect(destination);
        return stream = destination.stream;
      }
      const manager = createInputSourceManager({
        getMediaDevices: () => ({ getUserMedia: generate, getDisplayMedia: generate }),
      });
      const ids = [];
      try {
        tone.start();
        for (const activate of [manager.activateMic, manager.activateStream]) {
          const result = await activate();
          if (!result.ok) throw Error(JSON.stringify(result));
          const deadline = performance.now() + 5000;
          while (engine.readLevels().measurement?.C?.rms !== 0.25 && performance.now() < deadline) {
            await new Promise(resolve => requestAnimationFrame(resolve));
          }
          const v = engine.readLevels();
          if (v.measurement?.C?.rms !== 0.25) throw Error("Missing live PCM: " + JSON.stringify(v));
          ids.push(v.measurement.profile.sourceId);
          const recorder = engine.getRecorderTap();
          if (recorder.ensureStream() !== stream) throw Error("Recorder lost its upstream");
          recorder.releaseStream();
          const track = stream.getAudioTracks()[0];
          if (track.readyState !== "live") throw Error("Recorder stopped the input");
          track.stop();
          track.dispatchEvent(new Event("ended"));
          if (engine.readLevels().measurement) throw Error("Ended input retained a measurement");
        }
      } finally {
        await manager.teardownActiveSource({ reason: "test" });
        await ctx.close();
      }
      return ids;
    });
    assert.deepEqual(result, ["mic-1", "stream-2"]);
    await verifyShutdown(page);
    report.syntheticInputs = result;
  } finally {
    await page.close();
  }
}

// Observe the real File recorder branch at half volume, muted and restored.
// Closing that branch must leave both playback and the same probe run alive.
async function fileRecorder() {
  const page = await open(hosted);
  try {
    await page.goto(hosted + "source" + flag);
    await page.setContent('<input type="file">');
    const rate = await page.evaluate(async () => {
      const ctx = new AudioContext();
      await ctx.close();
      return ctx.sampleRate;
    });
    await page.setInputFiles("input", wave("recorder.wav", rate, [-16384, -8192]));
    report.fileRecorder = await page.evaluate(async () => {
      const { AudioEngine: engine } = await import("/src/js/audio/audio-engine.js");
      const { preferences, resolveSettings } = await import("/src/js/core/preferences.js");
      preferences.audio.volume = 0.5;
      resolveSettings();
      if (!await engine.loadFile(document.querySelector("input").files[0])) throw Error("File playback failed");
      const tap = engine.getRecorderTap();
      const stream = tap.ensureStream();
      const ctx = new AudioContext();
      const analyser = ctx.createAnalyser();
      ctx.createMediaStreamSource(stream).connect(analyser);
      const samples = new Float32Array(analyser.fftSize);
      let runId, lastEnd = -1;
      async function check(expected) {
        const deadline = performance.now() + 5000;
        while (performance.now() < deadline) {
          await new Promise(resolve => requestAnimationFrame(resolve));
          analyser.getFloatTimeDomainData(samples);
          const m = engine.readLevels().measurement;
          if (m?.C?.rms !== 0.375 || m.endFrame <= lastEnd || !samples.every(x => x === expected)) continue;
          runId ??= m.profile.runId;
          if (m.profile.runId !== runId) throw Error("Playback gain restarted analysis");
          lastEnd = m.endFrame;
          return samples[0];
        }
        throw Error("Recorder or level mismatch " + JSON.stringify([expected, samples[0], engine.readLevels()]));
      }
      try {
        const levels = [await check(-0.1875)];
        for (const muted of [true, false]) {
          preferences.audio.muted = muted;
          resolveSettings();
          engine.applyPlaybackSettingsLive();
          levels.push(await check(muted ? 0 : -0.1875));
        }
        tap.releaseStream();
        if (stream.getAudioTracks()[0].readyState !== "ended") throw Error("Recorder track leaked");
        await check(0);
        return levels;
      } finally {
        tap.releaseStream();
        engine.unload();
        await ctx.close();
      }
    });
    await verifyShutdown(page);
  } finally {
    await page.close();
  }
}

// Render an identical post-gain control. Withhold every slot to exhaust the
// actual processor, checking the samples it handed off as well as playback.
async function compareOutput(page, code, options) {
  return page.evaluate(async ({ code, packetFrames, pools }) => {
    async function render(rate, slots) {
      const length = 65536;
      const ctx = new OfflineAudioContext(2, length, rate);
      const src = ctx.createBufferSource();
      src.buffer = ctx.createBuffer(2, length, rate);
      const l = src.buffer.getChannelData(0), r = src.buffer.getChannelData(1);
      for (let i = 0; i < length; i++) {
        l[i] = (i % 31 - 15) / 32;
        r[i] = ((3 * i) % 29 - 13) / 32;
      }
      const gain = ctx.createGain();
      gain.gain.value = 0.5;
      src.connect(gain).connect(ctx.destination);
      const packets = [];
      if (slots) {
        await ctx.audioWorklet.addModule("data:text/javascript," + encodeURIComponent(code));
        const node = new AudioWorkletNode(ctx, "compare", {
          numberOfOutputs: 0, channelInterpretation: "discrete", processorOptions: { packetFrames },
        });
        src.connect(node);
        const { port1, port2 } = new MessageChannel();
        node.port.postMessage(port1, [port1]);
        port2.onmessage = event => packets.push(event.data);
        const pool = Array.from({ length: slots }, () => ({ samples: new Float32Array(2 * packetFrames) }));
        port2.postMessage(pool, pool.map(slot => slot.samples.buffer));
      }
      // Offline rendering can finish before the initial port handoff. Yield
      // at fixed boundaries and require positive evidence of full transfers.
      const pauses = [1024, 2048, 4096, 8192, 32768].map(end => ctx.suspend(end / rate));
      src.start();
      const output = ctx.startRendering();
      for (const pause of pauses) {
        await pause;
        await new Promise(resolve => setTimeout(resolve, 20));
        await ctx.resume();
      }
      const audio = await output;
      const left = src.buffer.getChannelData(0), right = src.buffer.getChannelData(1);
      for (const [c, input] of [left, right].entries()) {
        const outputPlane = audio.getChannelData(c);
        if (!outputPlane.every((x, i) => x === input[i] * 0.5)) throw Error("Unexpected half-gain signal");
      }
      if (packets.length !== slots) throw Error("Incomplete offline pool transfer");
      for (const [index, packet] of packets.entries()) {
        const { startFrame, samples } = packet;
        if (startFrame !== packets[0].firstFrame + index * packetFrames) throw Error("Misaligned packet");
        for (let i = 0; i < packetFrames; i++) {
          if (samples[i] !== left[startFrame + i] || samples[packetFrames + i] !== right[startFrame + i]) {
            throw Error("Pre-gain PCM mismatch");
          }
        }
      }
      return audio;
    }
    const results = [];
    for (const [rate, poolSize] of pools) {
      const control = await render(rate, 0);
      for (const slots of [2, poolSize]) {
        const tapped = await render(rate, slots);
        let maxError = 0;
        for (const c of [0, 1]) {
          const a = control.getChannelData(c), b = tapped.getChannelData(c);
          for (let i = 0; i < a.length; i++) maxError = Math.max(maxError, Math.abs(a[i] - b[i]));
        }
        if (maxError !== 0) throw Error("Post-gain output changed");
        results.push({ rate, slots, frames: tapped.length, maxError });
      }
    }
    return results;
  }, { code, ...options, pools: [44100, 48000, 96000].map(rate => [rate, packetCapacity(options, rate)]) });
}

// Source modules with native File playback at a fixed context rate. The
// default must work with no query, no AnalyserNode and no visualizer polling.
async function defaultEngine() {
  const page = await open(hosted, false);
  try {
    await page.goto(hosted + "source");
    await page.setContent('<input type="file" multiple>');
    const rate = 48000;
    const fixture = (name, values, floating) => wave(name, rate, values, floating, 6);
    const pair = fixture("power.wav", [0, 0]);
    const cycle = Buffer.alloc(8192 * 4);
    for (let i = 0; i < 8192; i++) {
      const phase = 2 * Math.PI * i / 8192;
      const v = Math.round(32768 * (0.01 * Math.cos(phase * 48) + 0.5 * Math.cos(phase * 1720)));
      cycle.writeInt16LE(v, 4 * i);
      cycle.writeInt16LE(v, 4 * i + 2);
    }
    pair.buffer.fill(cycle, 44);
    await page.setInputFiles("input", [pair, fixture("left.wav", [-16384, 0]),
      fixture("right.wav", [0, -16384]), fixture("inverse.wav", [-0.5, 0.5], true),
      fixture("mono.wav", [-8192]), fixture("opposed-pcm16.wav", [-16384, 16384])]);
    report.defaultEngine = await page.evaluate(async rate => {
      window.AudioContext = class extends AudioContext {
        constructor() { super({ sampleRate: rate }); }
        createAnalyser() { throw Error("Unexpected legacy analyzer"); }
        createChannelSplitter() { throw Error("Unexpected legacy splitter"); }
      };
      const { AudioEngine } = await import("/src/js/audio/audio-engine.js");
      const { preferences, resolveSettings } = await import("/src/js/core/preferences.js");
      const { state } = await import("/src/js/core/state.js");
      const { BandBankController } = await import("/src/js/audio/band-bank-controller.js");
      const { createAnalysisFrame, updateAnalysisFrame } = await import("/src/js/audio/analysis-frame.js");
      const { selectOrbAnalysis } = await import("/src/js/render/visualizer-runtime.js");
      const frame = createAnalysisFrame();
      const read = () => updateAnalysisFrame(frame, AudioEngine.sample(), state.bands);
      const files = document.querySelector("input").files;
      function expect(ok, reason) { if (!ok) throw Error(reason); }
      async function settled(accept) {
        const until = performance.now() + 5000;
        do {
          await new Promise(resolve => requestAnimationFrame(resolve));
          const f = read();
          if (f.spectrum.ready && accept(f)) return f;
        } while (performance.now() < until);
        throw Error("No eligible window " + JSON.stringify(AudioEngine.readLevels()));
      }
      const near = (x, y) => Math.abs(x - y) < 1e-6;
      try {
        expect(await AudioEngine.loadFile(files[0]), "Cannot play pair");
        await settled(f => f.spectrum.dominantIndex === 210);
        const first = frame.measurement;
        const result = frame.spectrum.measurement;
        const p = result.channels.C.powers;
        expect(frame.engine === "pcm" && result.runId === first.profile.runId, "Wrong analysis source");
        expect(result.endFrame - result.startFrame === 8192 && p[210] > 2000 * p[41], "M0 pair misranked");
        const drive = selectOrbAnalysis({ chanId: "C", bandIds: [41, 210] }, frame);
        const e = frame.channels.C.bandEnergies01;
        expect(drive.selectedDominantBandIndex === 210 && drive.energyOverride01 === (e[41] + e[210]) / 2,
          "Orb target selection changed");
        expect(frame.spectrum.energies01 === e, "Ring and global C diverged");
        // A quiet band must retain visual range alongside a much stronger one.
        const lowRms = result.channels.C.response[41];
        expect(lowRms > 0 && near(e[41], (20 * Math.log10(lowRms) + 90) / 70) &&
          e[210] > e[41] && e[210] < 1,
          "Expected a fixed dB display scale before averaging Orb targets");
        const pair = { winner: frame.spectrum.dominantIndex, lowPower: p[41], highPower: p[210] };
        preferences.visuals.particleColor = "#123456";
        resolveSettings();
        AudioEngine.applyAnalyserSettingsLive();
        expect(read().spectrum.measurement === result, "A color edit reset the spectrum");

        preferences.bands.distributionMode = "linear";
        resolveSettings();
        BandBankController.syncFromSettings();
        BandBankController.rebuildNow();
        AudioEngine.applyAnalyserSettingsLive();
        expect(!read().spectrum.ready && frame.ready, "Old projection survived or level history was lost");
        await settled(f => f.spectrum.measurement.configRevision === result.configRevision + 1);
        const edited = frame.spectrum.measurement;
        expect((edited.endFrame - result.endFrame) % result.hopFrames === 0, "Edge edit changed hop phase");

        preferences.audio.fftSize = 2048;
        resolveSettings();
        AudioEngine.applyAnalyserSettingsLive();
        expect(!read().spectrum.ready && frame.ready, "FFT resize retained old spectral data");
        await settled(f => f.spectrum.measurement.fftSize === 2048);
        expect(frame.measurement.profile.runId === first.profile.runId && frame.measurement.windows > first.windows,
          "Settings restarted valid levels");
        const centers = [];
        for (let i = 1; i < files.length; i++) {
          expect(await AudioEngine.loadFile(files[i]), "File replacement failed");
          await settled(f => i === 5 ? f.measurement.correlationLR === -1 && f.channels.L.rms === 0.5 :
            f.channels.C.rms === (i === 3 ? 0 : 0.25));
          const { L, R, C } = frame.channels;
          if (i < 3) {
            expect(!frame.monoLike && frame.measurement.correlationLR === null, "Hard pan classified as mono");
            expect(near((i === 1 ? L : R).rms, 0.5) && (i === 1 ? R : L).rms === 0, "Channel routing");
          }
          if (i === 3) expect(frame.spectrum.dominantIndex === null && frame.measurement.correlationLR === -1,
            "Cancellation manufactured a winner");
          if (i === 4) expect(frame.layout === "mono" && frame.measurement.L === null &&
            L.waveform === C.waveform && R.rms === C.rms, "Mono mirror mislabeled");
          // Browsers can normalize opposite signed PCM16 codes unequally.
          // For constant opposite levels the residue is half the imbalance.
          if (i === 5) expect(Math.abs(C.rms - Math.abs(L.rms - R.rms) / 2) < 1e-11,
            "The mid must retain actual decoder asymmetry");
          centers.push(C.rms);
        }
        return { pair, centers };
      } finally { AudioEngine.unload(); }
    }, rate);
    await verifyShutdown(page);
  } finally { await page.close(); }
}

async function unavailable() {
  const page = await open(portable, false);
  try {
    report.offlineRender = await compareOutput(page, `(${installCapture})("compare");`, CONFIG.levelProbe);
    const audio = wave("control.wav", 44100, [-16384, -8192]);
    await page.setInputFiles("#fileInput", audio);
    const advancing = () => page.waitForFunction(() => +document.querySelector("#scrubberCanvas").getAttribute("aria-valuenow") > 0.2);
    await advancing();
    assert.equal(await page.evaluate(() => "ap116Levels" in window), false);
    await page.waitForFunction(() => document.querySelector("#bandMeta").textContent.includes("PCM • ready"));
    assert.equal(page.workers().length, 1);
    await page.evaluate(() => document.querySelector("#btnClearQueue").click());
    await verifyShutdown(page);
    await page.addInitScript(() => { window.Worker = class { constructor() { throw Error("Worker denied"); } }; });
    await page.goto(portable + flag);
    await page.setInputFiles("#fileInput", audio);
    await page.waitForFunction(() => window.ap116Levels.status === "unavailable");
    await advancing();
    assert.equal(await page.evaluate(() => window.ap116Levels.measurement), null);
    report.playbackWithoutWorker = true;

    // A context with no worklet at graph creation has a visible compatibility
    // path. Denied worker creation above must never select it mid-session.
    await page.addInitScript(() => {
      Object.defineProperty(AudioContext.prototype, "audioWorklet", { get: () => undefined });
    });
    await page.reload();
    await page.setInputFiles("#fileInput", audio);
    await advancing();
    await page.waitForFunction(() => document.querySelector("#bandMeta").textContent
      .includes("AudioWorklet unavailable • Legacy analysis (deprecated)"));
    assert.equal(await page.evaluate(() => window.ap116Levels.status), "legacy");
    assert.equal(page.workers().length, 0);
    report.noWorkletCompatibility = true;
  } finally {
    await page.close();
  }
}

// Interrupt the current File, then let real EOF advance the queue. Unequal
// levels distinguish the next source from a delayed buffer of the old one.
async function churn() {
  const page = await open(portable);
  const session = await page.context().newCDPSession(page);
  const observations = [];
  let created = 0, closed = 0;
  page.on("worker", worker => { created++; worker.once("close", () => closed++); });
  const key = key => page.evaluate(key => {
    document.querySelector("#scrubberCanvas").dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    return window.ap116Levels.measurement === null;
  }, key);
  const checkpoint = async count => {
    await session.send("HeapProfiler.collectGarbage");
    assert.equal(page.workers().length, count === "clear" ? 0 : 1);
    const counters = await session.send("Memory.getDOMCounters");
    const { usedSize } = await session.send("Runtime.getHeapUsage");
    observations.push({ count, workers: page.workers().length, usedSize, ...counters });
  };
  const fresh = async old => {
    const handle = await page.waitForFunction(old => {
      const v = window.ap116Levels;
      return v.measurement?.valid && v.measurement.profile.runId !== old && v.spectrum && v;
    }, old);
    try { return await handle.jsonValue(); }
    finally { await handle.dispose(); }
  };
  try {
    await page.setInputFiles("#fileInput", [wave("a.wav", 44100, [-8192]), wave("b.wav", 44100, [-16384])]);
    const first = await fresh(null);
    assert.equal(first.measurement.C.rms, .25);
    let run = first.measurement.profile.runId;
    await checkpoint(0);
    for (let i = 1; i <= 12; i++) {
      assert.ok(await key(i % 2 ? "ArrowRight" : "Home"));
      const view = await fresh(run);
      const { profile } = view.measurement;
      assert.equal(profile.sourceId, first.measurement.profile.sourceId);
      assert.equal(view.measurement.C.rms, .25);
      assert.equal(view.spectrum.runId, profile.runId);
      assert.ok(view.spectrum.startFrame >= profile.firstFrame);
      run = profile.runId;
      if (i % 4 === 0) await checkpoint(i);
    }
    assert.ok(await key("End"));
    const next = await fresh(run);
    assert.notEqual(next.measurement.profile.sourceId, first.measurement.profile.sourceId);
    assert.equal(next.measurement.C.rms, .5);
    assert.equal(next.spectrum.runId, next.measurement.profile.runId);
    await page.evaluate(() => document.getElementById("btnClearQueue").click());
    await page.waitForFunction(() => window.ap116Levels.status === "idle");
    await verifyShutdown(page);
    assert.ok(created >= 14); // Two Files and twelve restarts.
    assert.equal(closed, created);
    await checkpoint("clear");
    report.lifecycle = { observations, created, closed };
  } finally { await page.close(); }
}

// Stub only acquisition. No physical microphone or display requests.
async function rejectedInputs() {
  const page = await open(hosted);
  try {
    await page.goto(hosted + "source" + flag);
    const result = await page.evaluate(async () => {
      const { InputSourceManager: manager } = await import("/src/js/audio/input-source-manager.js");
      const { AudioEngine: engine } = await import("/src/js/audio/audio-engine.js");
      const denied = async () => { throw new DOMException("denied by test", "NotAllowedError"); };
      const results = [];
      for (const request of [denied, undefined]) {
        navigator.mediaDevices.getUserMedia = request;
        navigator.mediaDevices.getDisplayMedia = request;
        for (const activate of [manager.activateMic, manager.activateStream]) {
          const result = await activate();
          if (result.ok || engine.readLevels().measurement) throw Error("Rejected input published measurements");
          results.push(result.errorCode);
        }
      }
      await manager.teardownActiveSource();
      return results;
    });
    assert.deepEqual(result, ["mic-denied", "stream-denied-or-cancelled", "mic-unsupported", "stream-unsupported"]);
    assert.equal(page.workers().length, 0);
    report.rejectedInputs = result;
  } finally { await page.close(); }
}

try {
  await defaultEngine();
  await fileRecorder();
  await sourceOwnership();
  await unavailable();
  await exercise(portable);
  await exercise(hosted);
  await churn();
  await rejectedInputs();
  assert.deepEqual(report.errors, []);
  console.log(JSON.stringify(report, null, 2));
} finally {
  await browser.close();
}
