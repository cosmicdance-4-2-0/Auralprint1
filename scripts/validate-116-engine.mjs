// AP116 M5. Compare portable builds with the same saved Scenes and
// generated stereo File. Run serially after building. See README for usage.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { CONFIG } from "../src/js/core/config.js";
import { encodePresetPayload, sanitizePreset } from "../src/js/presets/preset-codec.js";
import { decodePrefsFromHash } from "../src/js/presets/url-preset.js";

const root = resolve(import.meta.dirname, "..");
const release = process.env.AP_116_BASELINE || resolve(root, "docs/Canon/0.1.16/auralprint_0.1.16.html");
const candidate = resolve(root, "dist/auralprint_0.1.16.html");
const hash = file => createHash("sha256").update(readFileSync(file)).digest("hex");
const builds = { release: hash(release), candidate: hash(candidate) };
assert.equal(builds.release, "a7ccb6d0cffdc6641f7cc08fbce71b7087196b962267efae663819b2701d89db");
const repeats = Number(process.env.AP_REPEATS ?? 2);
assert.ok(Number.isSafeInteger(repeats) && repeats > 0);
const viewport = { width: 960, height: 540 };
const durationMs = 3000;
const fixture = name => JSON.parse(readFileSync(resolve(root, "tests/fixtures", name), "utf8"));
const factory = CONFIG.defaults;
const many = Array.from({ length: 32 }, (_, i) => ({
  ...factory.orbs[i % 2], id: "M5-" + i, startAngleRad: 2 * Math.PI * i / 32,
}));
const scenes = {
  empty: encodePresetPayload({ ...factory, orbs: [] }),
  factory: encodePresetPayload(factory),
  scene9: fixture("schema-9-scene.json"),
  scene12: { schema: 12, prefs: fixture("schema-12-full.json") },
  many: encodePresetPayload({ ...factory, orbs: many }),
  recording: encodePresetPayload(factory),
};

// 500 Hz left and 2 kHz right at 1/4 peak. Whole cycles per 20 ms.
function stereoFile(rate) {
  const frames = rate * 20;
  const b = Buffer.alloc(44 + 4 * frames);
  b.write("RIFF"); b.writeUInt32LE(b.length - 8, 4); b.write("WAVEfmt ", 8);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(2, 22);
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(4 * rate, 28);
  b.writeUInt16LE(4, 32); b.writeUInt16LE(16, 34); b.write("data", 36); b.writeUInt32LE(4 * frames, 40);
  for (let i = 0; i < frames; i++) {
    const phase = 2 * Math.PI * 500 * i / rate;
    b.writeInt16LE(Math.round(8192 * Math.sin(phase)), 44 + 4 * i);
    b.writeInt16LE(Math.round(8192 * Math.sin(4 * phase)), 46 + 4 * i);
  }
  return { name: "M5.wav", mimeType: "audio/wav", buffer: b };
}

function distribution(values) {
  if (!values.length) return null;
  values.sort((a, b) => a - b);
  const q = p => values[Math.ceil(p * values.length) - 1];
  return { n: values.length, median: q(.5), p95: q(.95), p99: q(.99), max: q(1) };
}

// Install only in the test tab. Count native analyzers and time real app
// callbacks. Do not poll PCM metadata inside the timed render loop.
function observe() {
  const probe = window.m5 = { analyzers: 0, frames: 0, times: [], intervals: [] };
  const media = AudioContext.prototype.createMediaElementSource;
  AudioContext.prototype.createMediaElementSource = function (el) {
    probe.el = el;
    probe.rate = this.sampleRate;
    probe.context = this;
    return media.call(this, el);
  };
  const analyzer = BaseAudioContext.prototype.createAnalyser;
  BaseAudioContext.prototype.createAnalyser = function () {
    probe.analyzers++;
    return analyzer.call(this);
  };
  const raf = requestAnimationFrame;
  window.requestAnimationFrame = callback => {
    if (callback.name !== "onAnimationFrame") return raf(callback);
    return raf(ts => {
      const start = performance.now();
      callback(ts);
      probe.frames++;
      if (probe.active) {
        probe.times.push(performance.now() - start);
        if (probe.last != null) probe.intervals.push(start - probe.last);
        probe.last = start;
      }
    });
  };
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
    async writeText() { throw Error("No system clipboard during tests"); },
  } });
}

async function processSample(session) {
  const { processInfo } = await session.send("SystemInfo.getProcessInfo");
  return { at: performance.now(), seconds: new Map(processInfo.map(p => [p.id, p.cpuTime])) };
}

// Includes the worker, renderer, browser and GPU service. Process churn makes
// the difference ambiguous. Never treat a missing process as zero cost.
function cpuCores(before, after) {
  if (before.seconds.size !== after.seconds.size) return null;
  let delta = 0;
  for (const [id, seconds] of after.seconds) {
    if (!before.seconds.has(id)) return null;
    delta += seconds - before.seconds.get(id);
  }
  return 1000 * delta / (after.at - before.at);
}

async function exercise(browser, system, file, engine, name, cycle) {
  const page = await browser.newPage({ viewport, deviceScaleFactor: 1, offline: true });
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  const pcm = engine === "pcm";
  const url = pathToFileURL(engine === "release" ? release : candidate);
  if (pcm) url.searchParams.set(CONFIG.levelProbe.queryKey, "1");
  if (engine === "rollback") url.searchParams.set(CONFIG.levelProbe.engineKey, "legacy");
  const wire = scenes[name];
  const expected = sanitizePreset(wire);
  url.hash = "p=" + Buffer.from(JSON.stringify(wire)).toString("base64url");
  const click = id => page.evaluate(id => document.getElementById(id).click(), id);
  const phase = value => page.waitForFunction(value =>
    document.getElementById("recordPanel").dataset.recordingPhase === value, value);
  try {
    await page.addInitScript(observe);
    await page.goto(url.href);
    await page.waitForFunction(() => window.m5.frames > 1);
    await page.setInputFiles("#fileInput", file);
    // Take identity from the first complete observation before recorder startup.
    const started = await page.waitForFunction(pcm => {
      if (!(window.m5.el?.currentTime > 0.6)) return false;
      if (!pcm) return true;
      const v = window.ap116Levels;
      return v.spectrum && v.measurement.profile.runId;
    }, pcm);
    const initialRun = pcm ? await started.jsonValue() : null;
    await started.dispose();
    const record = name === "recording";
    if (record) {
      await click("btnRecordStart");
      await phase("recording");
    }
    const before = await processSample(system);
    const result = await page.evaluate(async duration => {
      const p = window.m5;
      const start = p.el.currentTime;
      const initial = window.ap116Levels;
      p.active = true;
      await new Promise(resolve => setTimeout(resolve, duration));
      p.active = false;
      const v = window.ap116Levels;
      return {
        times: p.times, intervals: p.intervals, rate: p.rate, analyzers: p.analyzers,
        playedSeconds: p.el.currentTime - start, startStatus: initial?.status,
        startRun: initial?.measurement?.profile.runId,
        boundaryFrame: Math.round(p.context.currentTime * p.rate),
        end: v && { runId: v.measurement?.profile.runId, status: v.status, dropped: v.dropped,
          ageFrames: v.ageFrames, endFrame: v.measurement?.endFrame,
          missing: v.measurement?.missingFrames, highWater: v.highWater, fftSize: v.spectrum?.fftSize },
      };
    }, durationMs);
    const after = await processSample(system);
    const workers = page.workers().length;
    const { times, intervals, ...values } = result;
    const row = { cycle, engine, name, orbs: expected.orbs.length, ring: expected.bands.overlay.enabled,
      fftSize: expected.audio.fftSize, ...values, workers, elapsedMs: after.at - before.at,
      cpuCores: cpuCores(before, after), appCallbackMs: distribution(times), frameIntervalMs: distribution(intervals) };
    report.runs.push(row); // Preserve actual counters even when a gate fails.
    if (record) {
      await click("btnRecordStop");
      await phase("complete");
      const download = page.waitForEvent("download");
      await click("btnRecordDownloadLast");
      const bytes = readFileSync(await (await download).path());
      row.exportBytes = bytes.length;
      assert.ok(bytes.length > 0);
      if (process.env.AP_RECORDINGS) {
        writeFileSync(resolve(process.env.AP_RECORDINGS, engine + "-" + cycle + ".webm"), bytes, { flag: "wx" });
      }
    }
    if (pcm) {
      // A current reading can still end before the timed boundary. Require
      // evidence through it, without replacing an unavailable endpoint.
      const covered = await page.waitForFunction(frame => {
        const v = window.ap116Levels;
        if (!v.measurement?.valid || v.measurement.endFrame < frame) return false;
        return { runId: v.measurement.profile.runId, endFrame: v.measurement.endFrame,
          dropped: v.dropped, missing: v.measurement.missingFrames, highWater: v.highWater };
      }, result.boundaryFrame, { timeout: 3000 });
      row.followup = await covered.jsonValue();
      await covered.dispose();
    }
    await click("btnShare");
    await page.waitForFunction(() => /^Share link /.test(document.getElementById("sceneStatus").textContent));
    assert.deepEqual(await decodePrefsFromHash(new URL(page.url()).hash), expected, "Shared Scene changed");
    await click("btnClearQueue");
    await page.waitForFunction(() => document.getElementById("btnPlay").disabled);
    const signal = AbortSignal.timeout(3000);
    await Promise.all(page.workers().map(w => once(w, "close", { signal })));
    assert.equal(page.workers().length, 0);
    assert.deepEqual(errors, []);
    assert.ok(times.length > 1 && result.playedSeconds > 0);
    assert.equal(workers, pcm ? 1 : 0);
    assert.equal(result.analyzers, pcm ? 0 : 3);
    if (pcm) {
      assert.ok(!result.startRun || result.startRun === initialRun, "Changed run during startup");
      assert.equal(row.followup.runId, initialRun, "New run before coverage was established");
      assert.equal(row.followup.dropped, 0, "Capture pool exhausted through follow-up");
      assert.equal(row.followup.missing, 0, "Incomplete coverage through follow-up");
      assert.equal(result.end.status, "ready", "Final reading unavailable");
      assert.equal(result.end.runId, initialRun, "Unexpected restart");
      assert.equal(result.end.fftSize, expected.audio.fftSize, "Unexpected FFT setting");
      assert.equal(result.end.dropped, 0, "Capture pool exhausted");
      assert.equal(result.end.missing, 0, "Incomplete sample coverage");
    }
  } finally { await page.close(); }
}

const browser = await chromium.launch({ executablePath: process.env.AP_CHROMIUM_PATH,
  args: ["--autoplay-policy=no-user-gesture-required", "--mute-audio"] });
const report = { builds, browser: browser.version(), platform: process.platform, viewport, durationMs, runs: [], errors: [] };
try {
  const system = await browser.newBrowserCDPSession();
  const query = await browser.newPage();
  const rate = await query.evaluate(async () => {
    const ctx = new AudioContext();
    await ctx.close();
    return ctx.sampleRate;
  });
  await query.close();
  const file = stereoFile(rate);
  for (let cycle = 1; cycle <= repeats; cycle++) {
    for (const name of Object.keys(scenes)) {
      const engines = cycle % 2 ? ["release", "pcm"] : ["pcm", "release"];
      if (cycle === 1) engines.push("rollback");
      for (const engine of engines) {
        try {
          await exercise(browser, system, file, engine, name, cycle);
        } catch (error) {
          report.errors.push({ cycle, engine, name, message: error.message });
        }
        console.error(cycle, engine, name, report.errors.length, "errors so far");
      }
    }
  }
} finally {
  await browser.close();
  console.log(JSON.stringify(report, null, 2));
}
assert.deepEqual(report.errors, []);
