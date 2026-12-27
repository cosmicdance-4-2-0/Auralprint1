import test from "node:test";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { createLevelProbe } from "../src/js/audio/level-probe.js";
import { CONFIG } from "../src/js/core/config.js";

// Control registration and callback order, including already dispatched work
// that can complete after its old owner has been replaced.
function host(t) {
  const nodes = [], workers = [], removed = [], connected = [];
  const modules = Promise.withResolvers();
  const context = Object.assign(new EventTarget(), {
    state: "running", sampleRate: 48000, currentTime: 0,
    audioWorklet: { calls: 0, addModule() { this.calls++; return modules.promise; } },
  });
  const track = Object.assign(new EventTarget(), { enabled: true, muted: false, readyState: "live" });
  const source = {
    connect(node) { connected.push(node); },
    disconnect(node) { removed.push(node); },
  };
  const probe = createLevelProbe(CONFIG.levelProbe);
  const original = { Worker: globalThis.Worker, AudioWorkletNode: globalThis.AudioWorkletNode };
  globalThis.Worker = class {
    constructor() { workers.push(this); }
    postMessage(data) {
      if (data) {
        this.profile = data.profile;
        data.port.close();
      }
    }
    terminate() { this.stopped = true; }
    deliver() {
      this.onmessage({ data: { measurement: { profile: this.profile, valid: true, endFrame: 960 } } });
    }
  };
  globalThis.AudioWorkletNode = class {
    constructor(ctx, name, options) {
      assert.equal(ctx, context);
      assert.equal(options.numberOfOutputs, 0);
      nodes.push(this);
      this.port = {
        postMessage(port) { port?.close(); },
        close() { this.closed = true; },
      };
    }
  };
  t.after(() => {
    probe.detach();
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete globalThis[name];
      else globalThis[name] = value;
    }
  });
  const attach = () => probe.attach(context, source, "stream", null, track);
  return { probe, context, track, nodes, workers, connected, removed, modules, attach };
}

test("M2: only the last source can attach after delayed worklet registration", async t => {
  const h = host(t);
  h.attach();
  h.attach();
  assert.equal(h.context.audioWorklet.calls, 1);
  h.modules.resolve();
  await h.modules.promise;
  assert.equal(h.workers.length, 1);
  assert.equal(h.workers[0].profile.sourceId, "stream-2");
  assert.deepEqual(h.connected, h.nodes);
  h.probe.detach();
  h.probe.detach();
  assert.deepEqual(h.removed, h.nodes);
  assert.equal(h.nodes[0].port.closed, true);
  assert.equal(h.workers[0].stopped, true);
  assert.equal(h.track.readyState, "live");
  assert.equal(getEventListeners(h.context, "statechange").length, 0);
  for (const name of ["mute", "unmute", "ended"]) assert.equal(getEventListeners(h.track, name).length, 0);
  h.workers[0].deliver();
  assert.equal(h.probe.read().status, "idle");
});

test("M2: no stale window on suspension, track mute, old callbacks or worker failure", async t => {
  const h = host(t);
  h.modules.resolve();
  h.attach();
  await h.modules.promise;
  const first = h.workers[0];
  h.context.currentTime = 0.02;
  first.deliver();
  const initial = h.probe.read();
  assert.equal(initial.status, "ready");
  assert.ok(Object.isFrozen(initial.measurement.profile));
  h.context.currentTime = 1;
  assert.equal(h.probe.read().status, "stale");
  assert.equal(h.probe.read().measurement, null);
  h.context.state = "suspended";
  h.context.dispatchEvent(new Event("statechange"));
  assert.equal(h.probe.read().status, "context-inactive");
  h.context.state = "running";
  h.context.dispatchEvent(new Event("statechange"));
  await h.modules.promise;
  first.deliver();
  h.nodes[0].onprocessorerror();
  assert.equal(h.probe.read().status, "starting");
  assert.notEqual(first.profile.runId, h.workers[1].profile.runId);
  h.track.muted = true;
  h.track.dispatchEvent(new Event("mute"));
  assert.equal(h.probe.read().status, "track-muted");
  h.track.muted = false;
  h.track.dispatchEvent(new Event("unmute"));
  await h.modules.promise;
  const last = h.workers.at(-1);
  last.onerror({ preventDefault() {} });
  last.deliver();
  assert.deepEqual(h.probe.read(), { status: "worker-error", measurement: null });
  assert.equal(h.workers.length, 3);
  assert.ok(h.workers.every(w => w.stopped));
  assert.deepEqual(h.removed, h.nodes);
});

test("M2: a denied module leaves the source alone with an explicit unavailable result", async t => {
  const h = host(t);
  h.attach();
  h.modules.reject(new Error("Module blocked"));
  await assert.rejects(h.modules.promise);
  assert.equal(h.probe.read().status, "unavailable");
  assert.equal(h.connected.length + h.workers.length + h.removed.length, 0);
});
