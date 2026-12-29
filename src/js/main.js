import { simulationDeltaSec, visualMotionDeltaSec } from "./core/timing.js";
import { CONFIG } from "./core/config.js";
import { runtime, resolveSettings } from "./core/preferences.js";
import { state } from "./core/state.js";
import { resizeCanvasToDisplaySize } from "./core/spaces.js";
import { UrlPreset } from "./presets/url-preset.js";
import { BandBankController } from "./audio/band-bank-controller.js";
import { AudioEngine } from "./audio/audio-engine.js";
import { createAnalysisFrame, updateAnalysisFrame } from "./audio/analysis-frame.js";
import { InputSourceManager } from "./audio/input-source-manager.js";
import { Scrubber } from "./audio/scrubber.js";
import { Renderer } from "./render/renderer.js";
import { RecorderEngine } from "./recording/recorder-engine.js";
import { UI } from "./ui/ui.js";
import { restoreSceneCamera } from "./ui/scene-camera-actions.js";
import { initOrbs } from "./render/orb-runtime.js";
import { VisualizerRuntime } from "./render/visualizer-runtime.js";

/* =============================================================================
   Boot / loop
   ========================================================================== */
const analysisFrame = createAnalysisFrame();
const visualizerFrameContext = {
  dtSec: 0, // Existing bounded emission-work delta.
  motionDtSec: 0, // Visible elapsed time, with discontinuities discarded.
  nowSec: 0,
  simPaused: false,
  analysisFrame,
};

function requestFrame() {
  requestAnimationFrame(onAnimationFrame);
}

function expiredView(frame) {
  // A missing FFT during warmup or after a gap has no age. It must
  // reach consumers immediately, as must measured silence and faults.
  return frame.engine === "pcm" && (frame.status === "stale" ||
    (frame.ready && !frame.spectrum.ready && Number.isFinite(frame.spectrum.ageFrames)));
}

function onAnimationFrame(tsMs) {
  // A long draw can leave the worker waiting for its display slot. Allow
  // one paint opportunity for the coalesced reply before drawing a fallback.
  // If still late, show the interruption and keep yielding between draws
  // so a recovered worker can catch up even under sustained load.
  const wasExpired = expiredView(analysisFrame);
  let expired = false;
  try {
    updateAnalysisFrame(analysisFrame, AudioEngine.sample(), state.bands);
    expired = expiredView(analysisFrame);
  } finally {
    requestAnimationFrame(expired ? requestFrame : onAnimationFrame);
  }
  if (expired && !wasExpired) return;

  resizeCanvasToDisplaySize();

  const validTimestamp = Number.isFinite(tsMs) && tsMs >= 0;
  const elapsedSec = validTimestamp && state.time.lastTimestampMs !== null
    ? (tsMs - state.time.lastTimestampMs) / 1000 : 0;
  // Always rebase: no motion or emission debt survives suspension/invalid time.
  state.time.lastTimestampMs = validTimestamp ? tsMs : null;
  const hidden = typeof document !== "undefined" && document.hidden === true;
  const motionDtSec = hidden ? 0 : visualMotionDeltaSec(elapsedSec);
  const dtSec = motionDtSec > 0
    ? simulationDeltaSec(elapsedSec, runtime.settings.timing?.maxDeltaTimeSec) : 0;
  const nowSec = performance.now() / 1000;

  UI.updateCamera(motionDtSec);

  visualizerFrameContext.dtSec = dtSec;
  visualizerFrameContext.motionDtSec = motionDtSec;
  visualizerFrameContext.nowSec = nowSec;
  visualizerFrameContext.simPaused = state.time.simPaused;
  VisualizerRuntime.update(visualizerFrameContext);
  VisualizerRuntime.render(Renderer, visualizerFrameContext);
  UI.refreshAllUiText(analysisFrame);
  Scrubber.draw(); // update playhead position every frame
}

function rebaseVisualFrameClock() {
  state.time.lastTimestampMs = null;
}

async function main() {
  // Development opt-in. Expose snapshots only, never a graph or PCM buffer.
  if (new URLSearchParams(window.location?.search).get(CONFIG.levelProbe.queryKey) === "1" &&
      !(CONFIG.levelProbe.queryKey in window)) {
    Object.defineProperty(window, CONFIG.levelProbe.queryKey, { get: AudioEngine.readLevels });
  }
  UI.setCssVarsFromConfig();

  state.canvas = document.getElementById("c");
  state.ctx = state.canvas.getContext("2d", { alpha: false });

  resolveSettings();
  // No subsystem initialization or application frame runs before a compressed
  // preset finishes admission. If the hash changes while decoding, load the
  // winning request before initializing the authored/live camera and runtimes.
  let imported;
  do { imported = await UrlPreset.applyFromLocationHashAsync(); } while (imported.stale);
  const presetApplied = imported.ok;
  resolveSettings();
  if (presetApplied) restoreSceneCamera();
  InputSourceManager.init({
    onExternalLiveInputReset: UI.resetTrackVisualState,
  });

  BandBankController.syncFromSettings();
  BandBankController.rebuildNow();
  initOrbs();

  // RecorderEngine bootstraps against read-only app seams only.
  RecorderEngine.init({
    config: CONFIG.recording,
    stateRef: state.recording,
    // Renderer owns the canonical display canvas. Recording reads it through
    // a tap descriptor only; it does not create an alternate render path.
    getRenderTap: Renderer.getRecorderTap,
    // Delegate to AudioEngine's canonical recorder-audio interface.
    // This returns { isLoaded, isPlaying, filename, ensureStream(), releaseStream() }.
    // ensureStream() yields the current recordable source audio without turning on
    // local monitoring for live inputs.
    getAudioTap: () => AudioEngine.getRecorderTap(),
  });

  UI.wireControls();
  UI.applyPrefs(null); // null = silent boot; no "Updated: boot" toast on first load
  UI.refreshRecordingUi();

  Scrubber.init(document.getElementById("scrubberCanvas"));
  UI.refreshAllUiText(analysisFrame);

  resizeCanvasToDisplaySize();
  window.addEventListener("resize", resizeCanvasToDisplaySize);
  document.addEventListener("visibilitychange", rebaseVisualFrameClock);

  requestFrame();
}

main();

export { onAnimationFrame, main };
