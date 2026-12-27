// AP116 M3. The worker calls this after level-run admits the same packet.
// All views are worker-owned until structured clone publishes a snapshot.
// The spectral clock is independent of the level clock and display rate.
export function createSpectrumRun(profile, settings, createKernel) {
  const { runId, sampleRateHz, layout } = profile;
  const stereo = layout === "stereo";
  if (!stereo && layout !== "mono") throw new RangeError("An observed layout is required");
  let kernel, partition, size, hop, revision, smoothing, previousEdges;
  let left, right, channels, remaining, index, metadata, latest;
  let next = profile.firstFrame;

  function reset() {
    latest = null;
    index = 0;
    remaining = size;
  }

  function configure(config) {
    const { fftSize, edges, configRevision, smoothingTimeConstant, referenceHz } = config;
    if (revision !== undefined && configRevision <= revision) return;
    const resize = fftSize !== size;
    const remap = resize || edges.length !== previousEdges.length || edges.some((hz, i) => hz !== previousEdges[i]);
    if (resize) {
      size = fftSize;
      hop = size / 4;
      kernel = createKernel(size, sampleRateHz);
      left = new Float32Array(size);
      right = stereo ? new Float32Array(size) : null;
      reset();
    }
    if (remap) {
      partition = kernel.partition(edges);
      previousEdges = edges;
      const bandCount = edges.length - 1;
      const channel = () => ({
        timeDomain: new Float64Array(size),
        powers: new Float64Array(bandCount),
        response: new Float64Array(bandCount),
      });
      channels = { C: channel(), L: stereo ? channel() : null, R: stereo ? channel() : null };
      // Edge changes keep valid input and hop phase, retiring the old projection.
      latest = null;
    }
    // The existing slider is a retention factor per reference tick. Apply
    // exponential decay to visual RMS only, at the actual hop duration.
    smoothing = smoothingTimeConstant ** (hop * referenceHz / sampleRateHz);
    revision = configRevision;
    metadata = { runId, configRevision: revision, sampleRateHz, layout, fftSize: size, hopFrames: hop,
      method: "periodic-blackman", binHz: kernel.binHz, enbwHz: kernel.enbwHz, unresolved: partition.unresolved };
  }

  function project(channel) {
    const { timeDomain, powers, response } = channel;
    partition.integrate(kernel.transform(timeDomain).psd, powers);
    for (let i = 0; i < powers.length; i++) {
      const rms = Math.sqrt(powers[i]);
      response[i] = latest ? smoothing * response[i] + (1 - smoothing) * rms : rms;
    }
  }

  function complete(endFrame) {
    const { L, R, C } = channels;
    for (let i = 0, j = index; i < size; i++, j = (j + 1) % size) {
      if (stereo) {
        L.timeDomain[i] = left[j];
        R.timeDomain[i] = right[j];
        C.timeDomain[i] = (left[j] + right[j]) * 0.5;
      } else C.timeDomain[i] = left[j];
    }
    if (stereo) { project(L); project(R); }
    project(C);
    const winners = [];
    let max = 0;
    for (let i = 0; i < C.powers.length; i++) {
      if (C.powers[i] > max) { max = C.powers[i]; winners.length = 0; }
      if (max && C.powers[i] === max) winners.push(i);
    }
    latest = { ...metadata, startFrame: endFrame - size, endFrame, channels, winners };
    remaining = hop;
  }

  function push(startFrame, planes) {
    if (startFrame !== next) reset();
    const [l, r] = planes;
    next = startFrame + l.length;
    if (planes.length !== (stereo ? 2 : 1)) {
      reset();
      return null;
    }
    for (let i = 0; i < l.length; i++) {
      if (!Number.isFinite(l[i]) || (stereo && !Number.isFinite(r[i]))) {
        reset();
        continue;
      }
      left[index] = l[i];
      if (stereo) right[index] = r[i];
      index = (index + 1) % size;
      if (--remaining === 0) complete(startFrame + i + 1);
    }
    return latest;
  }

  configure(settings);
  return { configure, push };
}
