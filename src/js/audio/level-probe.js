// AP116 M4. The analysis tap owns one graph edge. Playback, track lifetime
// and recording remain entirely under their usual owners.
import { deepFreeze } from "../core/utils.js";
import { createLevelRun } from "./level-run.js";
import { createSpectrumRun } from "./spectrum-run.js";
import { createSpectrumKernel } from "./spectrum.js";
import { installCapture, installLevelWorker } from "./level-pipeline.js";

const processor = "ap116-pcm";
const registrations = new WeakMap();

function register(context) {
  if (!registrations.has(context)) {
    // A data module also works from portable file URLs in Chromium, where
    // loading a Blob worklet can fail. Only embed our own bundled functions.
    const code = `(${installCapture})(${JSON.stringify(processor)});`;
    const url = "data:text/javascript;charset=utf-8," + encodeURIComponent(code);
    registrations.set(context, context.audioWorklet.addModule(url));
  }
  return registrations.get(context);
}

function createWorker() {
  const code = `(${installLevelWorker})(${createLevelRun}, ${createSpectrumRun}, ${createSpectrumKernel});`;
  const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
  try { return new Worker(url); }
  finally { URL.revokeObjectURL(url); }
}

function blocked({ context, media, track }) {
  if (context.state !== "running") return "context-inactive";
  if (media) {
    if (media.error) return "media-error";
    if (media.ended) return "ended";
    if (media.paused) return "paused";
    if (media.seeking) return "seeking";
    if (media.readyState < media.HAVE_FUTURE_DATA) return "waiting";
  } else {
    if (track?.readyState !== "live") return "track-unavailable";
    if (track.muted || !track.enabled) return "track-muted";
  }
  return null;
}

export function packetCapacity(policy, rate, durationMs = policy.poolMs) {
  return Math.ceil(rate * durationMs / (1000 * policy.packetFrames));
}

export function createLevelProbe(policy) {
  const { packetFrames } = policy;
  let sourceNumber = 0, runNumber = 0;
  let owner, active, latest, settings;
  let lastSpectrum = null;

  // Settings are resolved by the existing Scene owner. Compare values so
  // applying unrelated edits cannot restart either sample clock.
  function configure({ fftSize, smoothingTimeConstant }, lowHz, rate) {
    const edges = [...lowHz, rate / 2];
    if (settings && settings.fftSize === fftSize && settings.smoothingTimeConstant === smoothingTimeConstant &&
        settings.edges.length === edges.length && edges.every((hz, i) => hz === settings.edges[i])) return;
    lastSpectrum = null;
    settings = { fftSize, smoothingTimeConstant, edges, referenceHz: policy.smoothingReferenceHz,
      configRevision: (settings?.configRevision ?? -1) + 1 };
  }
  let status = "idle";

  function withdraw(reason) {
    const run = active;
    active = null;
    latest = null;
    lastSpectrum = null;
    status = reason;
    if (!run) return;
    if (run.node) {
      try { run.source.disconnect(run.node); } catch {}
      try { run.node.port.postMessage(null); } catch {}
      try { run.node.port.close(); } catch {}
    }
    try { run.worker?.terminate(); } catch {}
  }

  function detach() {
    const old = owner;
    owner = null;
    old?.abort.abort();
    withdraw("idle");
  }

  async function start(session) {
    const { context, source, sourceId } = session;
    const rate = context.sampleRate;
    const runId = String(++runNumber);
    const hopFrames = Math.round(rate * policy.hopMs / 1000);
    const poolSize = packetCapacity(policy, rate);
    const profile = {
      runId, sourceId, tap: "pre-volume", sampleRateHz: rate, configRevision: 0,
      windowFrames: Math.round(rate * policy.windowMs / 1000), hopFrames,
    };
    // Queued input may still be useful for overlap after the view expires.
    const freshnessFrames = packetCapacity(policy, rate, policy.freshnessMs) * packetFrames;
    const run = {
      source, freshnessFrames, maxAgeFrames: freshnessFrames + hopFrames,
      startedAt: Math.round(context.currentTime * rate),
    };
    active = run;
    status = "starting";
    const fail = reason => { if (active === run) withdraw(reason); };
    try {
      await register(context);
      if (active !== run) return;
      const reason = blocked(session);
      if (reason) return fail(reason);

      const worker = run.worker = createWorker();
      worker.onerror = event => { event.preventDefault(); fail("worker-error"); };
      worker.onmessageerror = () => fail("worker-error");
      worker.onmessage = ({ data }) => {
        if (active !== run) return;
        if (data?.measurement?.profile?.runId !== runId) return fail("invalid-run");
        const { spectrum, ...levels } = data;
        if (spectrum !== undefined) {
          if (spectrum && spectrum.runId !== runId) return fail("invalid-run");
          lastSpectrum = spectrum && spectrum.configRevision === settings?.configRevision ? spectrum : null;
        }
        latest = deepFreeze(levels);
        status = levels.measurement.valid ? "ready" : levels.measurement.reason;
        try {
          worker.postMessage(run.sent === settings ? null : settings);
          run.sent = settings;
        } catch { fail("worker-error"); }
      };
      const node = run.node = new AudioWorkletNode(context, processor, {
        numberOfInputs: 1, numberOfOutputs: 0,
        channelCountMode: "max", channelInterpretation: "discrete",
        processorOptions: { poolSize, packetFrames },
      });
      node.onprocessorerror = () => fail("processor-error");
      node.port.onmessage = event => fail(event.data);
      node.port.onmessageerror = () => fail("processor-error");
      const { port1, port2 } = new MessageChannel();
      node.port.postMessage(port1, [port1]);
      run.sent = settings;
      worker.postMessage({ port: port2, profile, packetFrames, poolSize, settings }, [port2]);
      source.connect(node);
    } catch {
      fail("unavailable");
    }
  }

  function attach(context, source, kind, media, track) {
    detach();
    if (!context.audioWorklet || typeof AudioWorkletNode === "undefined" || typeof Worker === "undefined") {
      status = "unavailable";
      return;
    }
    const session = { context, source, media, track, sourceId: kind + "-" + ++sourceNumber, abort: new AbortController() };
    owner = session;
    const sync = () => {
      if (owner !== session) return;
      const reason = blocked(session);
      if (reason) withdraw(reason);
      else if (!active) start(session);
    };
    const listen = (target, name, fn) => target.addEventListener(name, fn, { signal: session.abort.signal });
    listen(context, "statechange", sync);
    if (media) {
      listen(media, "playing", sync);
      listen(media, "seeked", sync);
      listen(media, "seeking", () => { if (owner === session) withdraw("seeking"); });
      listen(media, "waiting", () => { if (owner === session) withdraw("waiting"); });
    } else if (track) {
      listen(track, "ended", sync);
      listen(track, "mute", sync);
      listen(track, "unmute", sync);
    }
    sync();
  }

  function read() {
    const reason = owner && blocked(owner);
    if (reason || !active) return { status: reason || status, measurement: null };
    const { context } = owner;
    const lastFrame = latest?.measurement.endFrame ?? active.startedAt;
    const frame = Math.round(context.currentTime * context.sampleRate);
    const ageFrames = Math.max(0, frame - lastFrame);
    // A stalled worker cannot certify its own trailing loss. Report unknown
    // coverage until a fresh observation arrives, never age a gap into silence.
    if (ageFrames > active.maxAgeFrames) return { status: "stale", ageFrames, measurement: null };
    const spectrumAgeFrames = lastSpectrum && Math.max(0, frame - lastSpectrum.endFrame);
    const spectrum = lastSpectrum && spectrumAgeFrames <= active.freshnessFrames + lastSpectrum.hopFrames
      ? lastSpectrum : null;
    return { measurement: null, ...latest, status, ageFrames, spectrum, spectrumAgeFrames };
  }

  return { attach, withdraw, detach, configure, read };
}
