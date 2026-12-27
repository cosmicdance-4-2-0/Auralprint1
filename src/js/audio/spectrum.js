// AP116 M3. Self-contained for embedding in the portable analysis worker.
// A plan owns its scratch space. transform() returns a borrowed view valid
// until the next call. Copy only results needed beyond that point.
export function createSpectrumKernel(size, sampleRateHz) {
  // At least two distinct positive window harmonics, with Uint16 reversal indices.
  if (!Number.isSafeInteger(size) || size < 8 || size > 65536 || (size & (size - 1)) ||
      !Number.isFinite(sampleRateHz) || sampleRateHz <= 0) {
    throw new RangeError("Expected a radix-two FFT size and positive sample rate");
  }
  const half = size / 2, bins = half + 1, binHz = sampleRateHz / size;
  const reverse = new Uint16Array(size);
  const window = new Float64Array(size);
  const cos = new Float64Array(half), sin = new Float64Array(half);
  let sum = 0, sumSquares = 0;
  for (let i = 0; i < size; i++) {
    reverse[i] = (reverse[i >> 1] >> 1) | ((i & 1) * half);
    const angle = 2 * Math.PI * i / size;
    if (i < half) {
      cos[i] = Math.cos(angle);
      sin[i] = -Math.sin(angle);
    }
    // Periodic Blackman, exact zero at the first sample. No detrending.
    const w = i === 0 ? 0 : 0.42 - 0.5 * Math.cos(angle) + 0.08 * Math.cos(2 * angle);
    window[i] = w;
    sum += w;
    sumSquares += w * w;
  }
  const re = new Float64Array(size), im = new Float64Array(size);
  const amplitude = new Float64Array(bins), psd = new Float64Array(bins);
  const view = { real: re.subarray(0, bins), imag: im.subarray(0, bins), amplitude, psd };

  function transform(samples) {
    if (samples.length !== size) throw new RangeError("Incomplete spectral window");
    im.fill(0);
    for (let i = 0; i < size; i++) {
      if (!Number.isFinite(samples[i])) throw new RangeError("Invalid PCM");
      re[reverse[i]] = samples[i] * window[i];
    }
    for (let width = 2; width <= size; width *= 2) {
      const stride = size / width;
      for (let start = 0; start < size; start += width) {
        const mid = start + width / 2;
        for (let a = start, k = 0; a < mid; a++, k += stride) {
          const b = a + width / 2;
          const r = cos[k] * re[b] - sin[k] * im[b];
          const j = sin[k] * re[b] + cos[k] * im[b];
          re[b] = re[a] - r;
          im[b] = im[a] - j;
          re[a] += r;
          im[a] += j;
        }
      }
    }
    for (let k = 0; k < bins; k++) {
      const paired = k === 0 || k === half ? 1 : 2;
      const square = re[k] * re[k] + im[k] * im[k];
      amplitude[k] = paired * Math.sqrt(square) / sum;
      psd[k] = paired * square / (sampleRateHz * sumSquares);
    }
    return view;
  }

  // Use the existing ordered Hz edges including explicit DC and Nyquist.
  // Integrate the fraction of each centered cell that overlaps a band.
  // The endpoint cells are half as wide but retain their entire bin power.
  function partition(edges) {
    const n = edges.length - 1;
    if (n < 1 || edges[0] !== 0 || edges[n] !== sampleRateHz / 2) {
      throw new RangeError("Band edges must cover DC through Nyquist");
    }
    const offsets = new Uint32Array(n + 1), indices = [], weights = [];
    const unresolved = [];
    for (let i = 0; i < n; i++) {
      const lo = edges[i], hi = edges[i + 1];
      if (!Number.isFinite(hi) || hi < lo) throw new RangeError("Invalid band edges");
      if (hi - lo < binHz) unresolved.push(i);
      for (let k = Math.max(0, Math.floor(lo / binHz + 0.5) - 1); k <= half; k++) {
        const left = Math.max(0, (k - 0.5) * binHz);
        if (left >= hi) break;
        const right = Math.min(sampleRateHz / 2, (k + 0.5) * binHz);
        const hz = Math.min(hi, right) - Math.max(lo, left);
        if (hz <= 0) continue;
        indices.push(k);
        weights.push(binHz * (hz / (right - left)));
      }
      offsets[i + 1] = indices.length;
    }

    function integrate(density, out = new Float64Array(n)) {
      if (density.length !== bins || out.length !== n) throw new RangeError("Spectrum geometry mismatch");
      for (let i = 0; i < n; i++) {
        let power = 0;
        for (let j = offsets[i]; j < offsets[i + 1]; j++) power += density[indices[j]] * weights[j];
        out[i] = power;
      }
      return out;
    }
    return { integrate, unresolved };
  }

  return { transform, partition, binHz, coherentGain: sum / size, energyGain: sumSquares / size,
    enbwHz: sampleRateHz * sumSquares / (sum * sum) };
}
