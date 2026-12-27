// AP116 M2. The optional tap owns one graph edge. Playback, track lifetime,
// recording and the legacy analyzers remain entirely under their usual owners.
import { deepFreeze } from "../core/utils.js";
import { createLevelRun } from "./level-run.js";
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
  const code = `(${installLevelWorker})(${createLevelRun});`;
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

export function createLevelProbe(policy) {
  const { packetFrames, poolSize } = policy;
  let sourceNumber = 0, runNumber = 0;
  let owner, active, latest;
  let status = "idle";

  function withdraw(reason) {
    const run = active;
    active = null;
    latest = null;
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
    const profile = {
      runId, sourceId, tap: "pre-volume", sampleRateHz: rate, configRevision: 0,
      windowFrames: Math.round(rate * policy.windowMs / 1000), hopFrames,
    };
    const run = {
      source, maxAgeFrames: poolSize * packetFrames + hopFrames,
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
        latest = deepFreeze(data);
        status = data.measurement.valid ? "ready" : data.measurement.reason;
        try { worker.postMessage(null); } catch { fail("worker-error"); }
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
      worker.postMessage({ port: port2, profile, packetFrames, poolSize }, [port2]);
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
    const ageFrames = Math.max(0, Math.round(context.currentTime * context.sampleRate) - lastFrame);
    // A stalled worker cannot certify its own trailing loss. Report unknown
    // coverage until a fresh observation arrives, never age a gap into silence.
    if (ageFrames > active.maxAgeFrames) return { status: "stale", ageFrames, measurement: null };
    return { measurement: null, ...latest, status, ageFrames };
  }

  return { attach, withdraw, detach, read };
}
