/* AP116 M4. These entry points run in separate realms, using built-ins
 * and the level and spectrum factories passed to the worker. Only the worker
 * receives capture packets. The main thread reads the latest analysis view.
 */
export function installCapture(name) {
  class Capture extends AudioWorkletProcessor {
    constructor({ processorOptions: { packetFrames } }) {
      super();
      this.size = packetFrames;
      this.held = 0;
      this.channels = 0;
      this.dropped = 0;
      this.port.onmessage = ({ data }) => {
        if (!data) {
          this.done = true;
          this.pipe?.close();
          this.port.close();
          return;
        }
        this.pipe = data;
        this.pipe.onmessage = event => {
          if (this.free) this.free.push(event.data);
          else this.free = event.data; // worker ready, all slots transferred together
        };
        this.pipe.onmessageerror = () => this.fail("buffer-error");
      };
    }

    fail(reason) {
      this.done = true;
      this.port.postMessage(reason);
      return false;
    }

    process(inputs) {
      if (this.done) return false;
      const input = inputs[0];
      if (!this.free || !input.length) return true;
      if (input.length > 2) return this.fail("unsupported-layout");
      if (this.channels && input.length !== this.channels) return this.fail("layout-changed");
      this.channels = input.length;
      this.firstFrame ??= currentFrame;
      // Discard any partial prefix on a clock jump. M1 locates the hole
      // from the next actual packet position, even after pool exhaustion.
      if (currentFrame !== this.next && this.held) {
        this.free.push(this.current);
        this.current = null;
        this.held = 0;
      }
      const frames = input[0].length;
      this.next = currentFrame + frames;
      for (let i = 0; i < frames; i++) {
        // A return may arrive between two quanta of this packet. Keep the
        // partially filled slot off the free stack until its transfer.
        if (!this.held) this.current = this.free.pop();
        const packet = this.current;
        if (!packet) {
          this.dropped += frames - i;
          break;
        }
        if (!this.held) packet.startFrame = currentFrame + i;
        packet.samples[this.held] = input[0][i];
        if (this.channels === 2) packet.samples[this.size + this.held] = input[1][i];
        if (++this.held === this.size) {
          this.current = null;
          this.held = 0;
          packet.firstFrame = this.firstFrame;
          packet.channels = this.channels;
          packet.dropped = this.dropped;
          packet.freeAfterSend = this.free.length;
          this.pipe.postMessage(packet, [packet.samples.buffer]);
        }
      }
      return true;
    }
  }
  registerProcessor(name, Capture);
}

export function installLevelWorker(createRun, createSpectra, createKernel) {
  self.onmessage = ({ data: { port, profile, packetFrames, poolSize, settings } }) => {
    let run, spectra, previous, previousSpectrum, sentSpectrum, pending;
    let packets = 0, highWater = 0, busy = false;
    // At most one summary in transit and one replaceable pending summary.
    // Returning the display slot never controls PCM processing or recycling.
    function publish() {
      if (!busy && pending) {
        // A level hop need not clone a whole waveform. An explicit null
        // retires the old spectrum, an omitted field retains the last one.
        if (pending.spectrum === sentSpectrum) delete pending.spectrum;
        else sentSpectrum = pending.spectrum;
        self.postMessage(pending);
        pending = null;
        busy = true;
      }
    }
    self.onmessage = ({ data }) => {
      // Piggyback at most one current settings change on a display return.
      if (data) {
        settings = data;
        spectra?.configure(settings);
      }
      busy = false;
      publish();
    };
    port.onmessageerror = () => { throw new Error("Unreadable capture packet"); };
    port.onmessage = ({ data }) => {
      const { firstFrame, startFrame, samples, channels, dropped, freeAfterSend } = data;
      const { runId, configRevision } = profile;
      if (!run) {
        const observed = { ...profile, firstFrame, layout: channels === 1 ? "mono" : "stereo" };
        run = createRun(observed);
        if (settings) spectra = createSpectra(observed, settings, createKernel);
      }
      const planes = [samples.subarray(0, packetFrames)];
      if (channels === 2) planes.push(samples.subarray(packetFrames));
      const measurement = run.push({ runId, configRevision, startFrame, planes });
      const spectrum = spectra?.push(startFrame, planes);
      port.postMessage(data, [samples.buffer]);
      packets++;
      highWater = Math.max(highWater, poolSize - freeAfterSend);
      if (measurement !== previous || spectrum !== previousSpectrum) {
        previous = measurement;
        previousSpectrum = spectrum;
        pending = { measurement, spectrum, packets, highWater, dropped };
        publish();
      }
    };
    // Allocate off the render thread. Capture starts with actual slot ownership,
    // so worker startup delay cannot look like a mid-stream buffer overrun.
    const slots = Array.from({ length: poolSize }, () => ({ samples: new Float32Array(2 * packetFrames) }));
    port.postMessage(slots, slots.map(slot => slot.samples.buffer));
  };
}
