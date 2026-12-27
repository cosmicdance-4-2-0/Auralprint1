/* AP116 M1. One run per source, tap and resolved measurement profile.
 * Times are half-open intervals of AudioContext frames. Inputs are aligned
 * planar Float32 PCM, owned by the caller and stable for the duration of push.
 * The owner must allocate a fresh runId for every source change or restart.
 * read() returns the last immutable observation, including coverage since
 * firstFrame. Inspect valid before using levels. No samples are synthesized.
 */
// Keep this factory self-contained. The standalone build embeds the same
// function in its analysis worker without a second bundling step.
export function createLevelRun({
  runId, sourceId, tap, configRevision, layout, sampleRateHz, firstFrame, windowFrames, hopFrames,
}) {
  function level(sumSquares, samplePeak, length) {
    const meanSquare = sumSquares / length;
    const rms = Math.sqrt(meanSquare);
    return Object.freeze({ meanSquare, rms, samplePeak, crestRatio: rms ? samplePeak / rms : null });
  }

  // Recompute each complete window. This avoids accumulating subtraction error
  // as a loud transient leaves an otherwise quiet window. The order of the ring
  // slots is immaterial to these statistics and independent of packet boundaries.
  function measure(left, right) {
    let ll = 0, rr = 0, lr = 0, cc = 0;
    let peakL = 0, peakR = 0, peakC = 0;
    const n = left.length;
    for (let i = 0; i < n; i++) {
      const l = left[i];
      ll += l * l;
      peakL = Math.max(peakL, Math.abs(l));
      if (right) {
        const r = right[i];
        const c = (l + r) / 2;
        rr += r * r;
        lr += l * r;
        cc += c * c;
        peakR = Math.max(peakR, Math.abs(r));
        peakC = Math.max(peakC, Math.abs(c));
      }
    }
    const first = level(ll, peakL, n);
    if (!right) {
      // Confirmed mono. No synthetic left/right observations.
      return { L: null, R: null, C: first, meanChannelPower: first.meanSquare, correlationLR: null };
    }
    // Even the product of two squared minimum nonzero Float32 samples fits
    // in a Number. Only a zero-energy side has no direction. Bound roundoff.
    const correlationLR = ll && rr ? Math.max(-1, Math.min(1, lr / Math.sqrt(ll * rr))) : null;
    return {
      L: first, R: level(rr, peakR, n), C: level(cc, peakC, n),
      meanChannelPower: (ll + rr) / (2 * n), correlationLR,
    };
  }

  function frameIndex(value) {
    return Number.isSafeInteger(value) && value >= 0;
  }

  if (![runId, sourceId, tap].every(id => typeof id === "string" && id.trim()) ||
      !frameIndex(configRevision) || !["mono", "stereo", "unknown"].includes(layout)) {
    throw new TypeError("Expected a named run, source, tap, configuration revision and layout.");
  }
  if (!Number.isFinite(sampleRateHz) || sampleRateHz <= 0 || !frameIndex(firstFrame) ||
      !frameIndex(windowFrames) || !frameIndex(hopFrames) || hopFrames < 1 || hopFrames > windowFrames ||
      !Number.isSafeInteger(firstFrame + windowFrames)) {
    throw new RangeError("Expected a positive sample rate and representable window and hop.");
  }

  const profile = Object.freeze({
    runId, sourceId, tap, configRevision, layout, sampleRateHz, firstFrame, windowFrames, hopFrames,
    method: "rectangular-pcm",
  });
  const left = layout === "unknown" ? null : new Float32Array(windowFrames);
  const right = layout === "stereo" ? new Float32Array(windowFrames) : null;
  let nextFrame = firstFrame, writeAt = 0, untilWindow = windowFrames;
  let windows = 0, missingFrames = 0, invalidFrames = 0;
  let firstGap = null, lastBreak = null;
  let latest = snapshot(firstFrame, firstFrame, "warming-up");

  function snapshot(startFrame, endFrame, reason) {
    return Object.freeze({
      profile, startFrame, endFrame, windows, missingFrames, invalidFrames, firstGap, lastBreak,
      ...(reason ? { valid: false, reason } : { valid: true, ...measure(left, right) }),
    });
  }

  function interrupt(reason, startFrame, endFrame, planeCount) {
    if (reason === "gap") {
      firstGap ??= Object.freeze({ startFrame, endFrame });
      missingFrames += endFrame - startFrame;
    } else {
      invalidFrames += endFrame - startFrame;
    }
    // Packet splits must not change the reported span of a contiguous fault.
    if (lastBreak?.endFrame === startFrame && lastBreak.reason === reason && lastBreak.planeCount === planeCount) {
      startFrame = lastBreak.startFrame;
    }
    lastBreak = Object.freeze({ reason, startFrame, endFrame, planeCount });
    latest = snapshot(startFrame, endFrame, reason);
    writeAt = 0;
    untilWindow = windowFrames;
  }

  // Reject foreign, replayed or malformed packets before mutation. A subsequent
  // forward jump counts any omitted frames. Located faults reset overlap, even
  // if a complete new window can be delivered in the very same push.
  function push(block) {
    const { startFrame, planes } = block;
    if (block.runId !== runId || block.configRevision !== configRevision) {
      throw new RangeError("Packet belongs to a different run or configuration.");
    }
    if (!frameIndex(startFrame) || startFrame < nextFrame) {
      throw new RangeError("Expected a forward frame position.");
    }
    if (!Array.isArray(planes) || !planes.length || !planes[0]?.length) {
      throw new TypeError("Expected nonempty PCM planes.");
    }
    const length = planes[0].length;
    for (const plane of planes) {
      if (!(plane instanceof Float32Array) || plane.length !== length) {
        throw new TypeError("Expected aligned Float32 PCM planes.");
      }
    }
    const endFrame = startFrame + length;
    if (!Number.isSafeInteger(endFrame)) throw new RangeError("Unrepresentable end frame.");

    if (startFrame > nextFrame) interrupt("gap", nextFrame, startFrame, null);
    nextFrame = endFrame;
    if (!left || planes.length !== (right ? 2 : 1)) {
      interrupt(left ? "layout-mismatch" : "unknown-layout", startFrame, endFrame, planes.length);
      return latest;
    }

    for (let i = 0; i < length; i++) {
      const l = planes[0][i], r = right ? planes[1][i] : 0;
      if (!Number.isFinite(l) || !Number.isFinite(r)) {
        const badStart = startFrame + i;
        // Coalesce adjacent invalid frames before allocating an observation.
        while (i + 1 < length && (!Number.isFinite(planes[0][i + 1]) ||
            (right && !Number.isFinite(planes[1][i + 1])))) i++;
        interrupt("non-finite", badStart, startFrame + i + 1, planes.length);
        continue;
      }
      left[writeAt] = l;
      if (right) right[writeAt] = r;
      writeAt = (writeAt + 1) % windowFrames;
      if (--untilWindow === 0) {
        const end = startFrame + i + 1;
        windows++;
        latest = snapshot(end - windowFrames, end);
        untilWindow = hopFrames;
      }
    }
    return latest;
  }

  // A block may complete several windows. Retain just the last observation.
  // Reads never advance a clock, reset a counter or modify future calculations.
  return Object.freeze({ push, read: () => latest });
}
