// Optional real-browser diagnostic. Requires Playwright and Chromium; it is not
// part of npm test or the app build. Run after npm run build:
// node scripts/validate-stream-stereo.cjs --report=/path/to/report.json
// Use --engine=legacy for the deprecated adaptive-C/AnalyserNode control.
// Add --generator=/path/to/generator.html to try native capture of that tab.
// Add --chromium=/path/to/browser to override Playwright's browser resolution.
let chromium;
try {
  ({ chromium } = require('playwright'));
} catch (err) {
  if (err.code !== 'MODULE_NOT_FOUND' || !err.message.startsWith("Cannot find module 'playwright'")) throw err;
  console.error('This optional stereo diagnostic requires an environment with Playwright available. ' +
    'npm test and npm run build do not require Playwright. Run it from a Playwright-enabled developer environment.');
  process.exit(1);
}
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const option = name => process.argv.find(arg => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
const version = fs.readFileSync(path.join(root, 'version'), 'utf8').trim();

const engine = option('engine') ?? 'pcm';
assert.ok(['pcm', 'legacy'].includes(engine), 'Expected --engine=pcm or --engine=legacy');

// The default measures integrated power. Report the winning interval midpoint
// as a frequency estimate. The legacy control reads native dB bins directly.
function installReader(expected) {
  // Keep the original settling interval after each routing change. A current
  // level alone does not establish that a complete spectrum is available.
  window.settledSample = async audio => {
    let sample;
    for (let i = 0; i <= 100; i++) {
      sample = audio.sample();
      if (i >= 35 && (expected === 'legacy' || (sample.ready && sample.spectrum))) return sample;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw Error('No complete spectrum after settling: ' + sample.status);
  };
  window.readStereo = (sample, bank) => {
    if (sample.engine !== expected || !sample.ready) throw Error('Unexpected analysis ' + sample.status);
    function read(id) {
      const band = sample.bands[id];
      const rms = band.rms;
      if (expected === 'pcm') {
        const { channels, sampleRateHz } = sample.spectrum;
        const { powers } = channels[id] ?? channels.C;
        const peak = powers.indexOf(Math.max(...powers));
        const peakHz = powers[peak] ? (bank.lowHz[peak] + Math.min(sampleRateHz / 2, bank.highHz[peak])) / 2 : null;
        const db = hz => 10 * Math.log10(powers[bank.highHz.findIndex(edge => hz < edge)]);
        return { rms, peakHz, db440: db(440), db880: db(880) };
      }
      const rate = band.analyser.context.sampleRate;
      let peak = 0;
      for (let i = 1; i < band.freqDb.length; i++) if (band.freqDb[i] > band.freqDb[peak]) peak = i;
      const at = hz => band.freqDb[Math.round(hz * band.analyser.fftSize / rate)];
      return { rms, peakHz: peak * rate / band.analyser.fftSize, db440: at(440), db880: at(880) };
    }
    return { monoLike: sample.monoLike, correlation: sample.debug.corrLR, L: read('L'), R: read('R'), C: read('C') };
  };
}

(async () => {
  const server = http.createServer((req, res) => {
    const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    if (pathname === '/') { res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html><title>Stereo diagnostic</title>'); return; }
    const file = path.resolve(root, `.${pathname}`);
    if (!file.startsWith(root + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); res.end(); return; }
    res.setHeader('Content-Type', file.endsWith('.js') ? 'text/javascript' : file.endsWith('.html') ? 'text/html' : 'text/plain');
    res.end(fs.readFileSync(file));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  let browser;
  try {
    const chromiumPath = option('chromium');
    browser = await chromium.launch({ ...(chromiumPath ? { executablePath: chromiumPath } : {}), headless: true,
      args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--use-fake-ui-for-media-stream',
        '--auto-select-desktop-capture-source=Stereo Tone Generator', '--auto-select-tab-capture-source-by-title=Stereo Tone Generator'] });
    const page = await browser.newPage();
    const pageErrors = [];
    page.on('pageerror', err => pageErrors.push(err.message));
    const query = engine === 'legacy' ? '?ap116Engine=legacy' : '';
    await page.addInitScript(installReader, engine);
    await page.goto(origin + query);
    const graph = await page.evaluate(async () => {
      const { resolveSettings } = await import('/src/js/core/preferences.js'); resolveSettings();
      const { AudioEngine } = await import('/src/js/audio/audio-engine.js');
      const splitters = [];
      const original = AudioContext.prototype.createChannelSplitter;
      AudioContext.prototype.createChannelSplitter = function (...args) {
        const s = original.apply(this, args);
        splitters.push({ numberOfOutputs: s.numberOfOutputs, channelCount: s.channelCount,
          channelCountMode: s.channelCountMode, channelInterpretation: s.channelInterpretation });
        return s;
      };
      const ctx = new AudioContext(); await ctx.resume();
      const merger = ctx.createChannelMerger(2), destination = ctx.createMediaStreamDestination();
      merger.connect(destination);
      const left = ctx.createOscillator(), right = ctx.createOscillator();
      left.frequency.value = 440; right.frequency.value = 880;
      const gainL = ctx.createGain(), gainR = ctx.createGain();
      gainL.gain.value = gainR.gain.value = 0.2;
      left.connect(gainL); right.connect(gainR); gainL.connect(merger, 0, 0); gainR.connect(merger, 0, 1);
      left.start(); right.start();
      const { state } = await import('/src/js/core/state.js');
      const measure = async () => window.readStereo(await window.settledSample(AudioEngine), state.bands);
      await AudioEngine.attachMediaStreamSource(destination.stream, { monitorOutput: false });
      const stereo = { settings: destination.stream.getAudioTracks()[0].getSettings(), ...await measure() };
      gainR.gain.value = 0; const leftOnly = await measure();
      gainL.gain.value = 0; gainR.gain.value = 0.2; const rightOnly = await measure();
      gainL.gain.value = 0.2; gainR.disconnect(merger); gainL.connect(merger, 0, 1);
      const dualMono = { settings: destination.stream.getAudioTracks()[0].getSettings(), ...await measure() };
      AudioEngine.unload();
      const monoDestination = ctx.createMediaStreamDestination();
      monoDestination.channelCount = 1; monoDestination.channelCountMode = 'explicit'; monoDestination.channelInterpretation = 'discrete';
      gainL.connect(monoDestination); await new Promise(resolve => setTimeout(resolve, 200));
      await AudioEngine.attachMediaStreamSource(monoDestination.stream, { monitorOutput: false });
      const monoTrackObservation = { settings: monoDestination.stream.getAudioTracks()[0].getSettings(), ...await measure() };
      monoTrackObservation.rightSilent = monoTrackObservation.R.rms < 1e-6;
      AudioEngine.unload();
      // Same frequencies and amplitude through an actual stereo WAV media element.
      const rate = ctx.sampleRate, frames = rate * 4, dataBytes = frames * 4;
      const wav = new ArrayBuffer(44 + dataBytes), view = new DataView(wav);
      const text = (offset, value) => { for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i)); };
      text(0, 'RIFF'); view.setUint32(4, 36 + dataBytes, true); text(8, 'WAVE'); text(12, 'fmt ');
      view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 2, true);
      view.setUint32(24, rate, true); view.setUint32(28, rate * 4, true); view.setUint16(32, 4, true); view.setUint16(34, 16, true);
      text(36, 'data'); view.setUint32(40, dataBytes, true);
      for (let i = 0; i < frames; i++) {
        view.setInt16(44 + i * 4, Math.round(0.2 * 32767 * Math.sin(2 * Math.PI * 440 * i / rate)), true);
        view.setInt16(46 + i * 4, Math.round(0.2 * 32767 * Math.sin(2 * Math.PI * 880 * i / rate)), true);
      }
      if (!await AudioEngine.loadFile(new File([wav], 'stereo-440-880.wav', { type: 'audio/wav' }))) throw new Error('WAV playback failed');
      const file = await measure();
      AudioEngine.unload(); left.stop(); right.stop();
      destination.stream.getTracks().forEach(track => track.stop()); monoDestination.stream.getTracks().forEach(track => track.stop());
      await ctx.close(); AudioContext.prototype.createChannelSplitter = original;
      return { splitters, stereo, leftOnly, rightOnly, dualMono, monoTrackObservation, file };
    });
    const checkStereo = s => {
      assert.equal(s.monoLike, false);
      assert.ok(Math.abs(s.L.peakHz - 440) < 30); assert.ok(Math.abs(s.R.peakHz - 880) < 30);
      assert.ok(s.L.db440 - s.L.db880 > 30, 'Left separation (dB): ' + (s.L.db440 - s.L.db880));
      assert.ok(s.R.db880 - s.R.db440 > 30, 'Right separation (dB): ' + (s.R.db880 - s.R.db440));
      assert.ok(Math.abs((s.C.db440 - s.L.db440) + 6.02) < 1);
      assert.ok(Math.abs((s.C.db880 - s.R.db880) + 6.02) < 1);
    };
    checkStereo(graph.stereo); checkStereo(graph.file);
    assert.equal(graph.stereo.settings.channelCount, 2);
    for (const [s, active, silent] of [[graph.leftOnly, 'L', 'R'], [graph.rightOnly, 'R', 'L']]) {
      assert.equal(s.monoLike, engine === 'legacy'); assert.ok(s[silent].rms < 1e-6);
      if (engine === 'pcm') assert.equal(s.correlation, null);
      assert.ok(Math.abs(s.C.rms / s[active].rms - (engine === 'legacy' ? 1 : 0.5)) < 0.08);
    }
    assert.equal(graph.dualMono.settings.channelCount, 2); assert.equal(graph.dualMono.monoLike, true);
    if (engine === 'pcm') assert.deepEqual(graph.splitters, []);
    else assert.ok(graph.splitters.length > 0);
    for (const s of graph.splitters) assert.deepEqual(s, { numberOfOutputs: 2, channelCount: 2, channelCountMode: 'explicit', channelInterpretation: 'discrete' });

    const builtPage = await browser.newPage();
    builtPage.on('pageerror', err => pageErrors.push(err.message));
    await builtPage.goto(`${origin}/dist/auralprint_${version.slice(1)}.html` + (query || '?ap116Levels=1'));
    const builtArtifact = { acquisitionStubbed: true, sessions: [] };
    for (const mode of ['stereo', 'dual-mono', 'mono', 'unknown']) {
      await builtPage.evaluate(async ({ mode, engine }) => {
        const ctx = new AudioContext(); await ctx.resume();
        const streamDestination = ctx.createMediaStreamDestination();
        const merge = ctx.createChannelMerger(2);
        if (mode === 'dual-mono' && engine === 'pcm') {
          // A shared tone at 0.01 RMS must move the display without changing the tap.
          const scale = ctx.createGain();
          scale.gain.value = Math.SQRT2 * 0.01;
          merge.connect(scale).connect(streamDestination);
        } else merge.connect(streamDestination);
        const left = ctx.createOscillator(), right = ctx.createOscillator();
        left.frequency.value = 440; right.frequency.value = 880;
        if (mode === 'mono') { streamDestination.channelCount = 1; merge.disconnect(); left.connect(streamDestination); }
        else { left.connect(merge, 0, 0); (mode === 'dual-mono' ? left : right).connect(merge, 0, 1); }
        left.start(); right.start(); await new Promise(resolve => setTimeout(resolve, 200));
        if (mode === 'unknown') streamDestination.stream.getAudioTracks()[0].getSettings = () => ({});
        window.diagnosticSource = { ctx, left, right, stream: streamDestination.stream };
        navigator.mediaDevices.getDisplayMedia = async request => { window.diagnosticRequest = request; return streamDestination.stream; };
      }, { mode, engine });
      await builtPage.locator('#btnSourceStream').click();
      await builtPage.waitForFunction(() => document.querySelector('#audioStatus').textContent.startsWith('Stream live:'));
      await builtPage.waitForTimeout(1000);
      const status = await builtPage.locator('#audioStatus').textContent();
      const tap = await builtPage.evaluate(() => window.ap116Levels?.measurement);
      if (mode === 'unknown') assert.doesNotMatch(status, /Capture:/);
      else assert.match(status, mode === 'mono' ? /Capture: mono \(1ch\)/ : /Capture: 2ch/);
      if (engine === 'legacy') {
        assert.match(status, /legacy analysis .*deprecated/);
        assert.match(status, mode === 'mono' || mode === 'dual-mono' ? /Bands: mono-ish/ : /Bands: stereo/);
      } else {
        assert.doesNotMatch(status, /legacy/);
        assert.ok(tap?.valid);
        // A single-track capture can reach the context as two equal planes.
        // Inspect the observed layout independently of getSettings().
        if (tap.profile.layout === 'mono') {
          assert.equal(mode, 'mono');
          assert.equal(tap.L, null); assert.equal(tap.R, null); assert.equal(tap.correlationLR, null);
          assert.match(status, /Bands: mono \(L\/R mirrored\)/);
        } else {
          assert.equal(tap.profile.layout, 'stereo');
          if (mode === 'mono' || mode === 'dual-mono') {
            assert.ok(tap.L.rms > 0 && tap.L.rms === tap.R.rms && tap.correlationLR === 1);
            assert.match(status, /Bands: stereo \(L≈R\)/);
          } else {
            assert.ok(Math.abs(tap.correlationLR) < 0.1);
            assert.match(status, /Bands: stereo$/);
          }
        }
      }
      if (engine === 'pcm' && mode === 'dual-mono') {
        assert.ok(Math.abs(tap.C.rms - 0.01) < 0.0005, 'Unexpected Stream RMS');
        await builtPage.evaluate(() => document.querySelector('#btnOpenAnalysis').click());
        const displayed = await builtPage.waitForFunction(() => {
          const bars = document.querySelectorAll('.bandFill');
          if (bars.length === 256) return Math.max(...Array.from(bars, el => parseFloat(el.style.width)));
        }, null, { timeout: 5000 });
        const peak = await displayed.jsonValue();
        await displayed.dispose();
        // A coherent 0.01 RMS tone gives 71.4% before window and band-edge splitting.
        assert.ok(peak >= 60 && peak <= 72, `0.01 RMS Stream peak displayed at ${peak}%`);
        builtArtifact.streamPeakPercent = peak;
        await builtPage.evaluate(() => document.querySelector('#btnOpenAnalysis').click());
      }
      const request = await builtPage.evaluate(() => window.diagnosticRequest);
      assert.deepEqual(request, { video: true, audio: { channelCount: { ideal: 2 }, echoCancellation: { ideal: false }, noiseSuppression: { ideal: false }, autoGainControl: { ideal: false } } });
      builtArtifact.sessions.push({ mode, status, request, tapLayout: tap?.profile.layout });
      await builtPage.locator('#btnSourceFile').click();
      await builtPage.waitForFunction(() => !document.querySelector('#audioStatus').textContent.includes('Capture:'));
      await builtPage.evaluate(async () => { const s = window.diagnosticSource; s.left.stop(); s.right.stop(); await s.ctx.close(); });
    }
    const result = { version, engine, browser: await browser.version(), graph, builtArtifact, nativeDisplay: { attempted: false }, pageErrors };
    if (option('generator')) {
      const source = await browser.newPage();
      await source.route('**/generator.html', route => route.fulfill({ contentType: 'text/html', body: fs.readFileSync(option('generator'), 'utf8') }));
      await source.goto(`${origin}/generator.html`); await source.locator('#toggle').click();
      await source.waitForFunction(() => document.querySelector('#status').textContent.startsWith('Playing'));
      const capture = await browser.newPage();
      await capture.addInitScript(installReader, engine);
      await capture.goto(origin + query);
      await capture.evaluate(() => {
        const button = document.createElement('button'); button.id = 'capture'; button.textContent = 'Capture generator'; document.body.append(button);
        button.onclick = async () => {
          try {
            const { InputSourceManager } = await import('/src/js/audio/input-source-manager.js');
            const { AudioEngine } = await import('/src/js/audio/audio-engine.js');
            const { state } = await import('/src/js/core/state.js');
            const { resolveSettings } = await import('/src/js/core/preferences.js'); resolveSettings();
            const activation = await InputSourceManager.activateStream();
            const stream = activation.ok ? AudioEngine.getRecorderTap().ensureStream() : null;
            window.nativeResult = { attempted: true, activation, streamMeta: { ...state.source.streamMeta },
              trackSettings: stream ? stream.getAudioTracks().map(track => track.getSettings()) : [] };
            if (stream) {
              const sample = await window.settledSample(AudioEngine);
              window.nativeResult.analysis = window.readStereo(sample, state.bands);
              window.nativeResult.preservesStereo = state.source.streamMeta.audioChannelCount === 2 && !sample.monoLike
                && Math.abs(window.nativeResult.analysis.L.peakHz - 440) < 30 && Math.abs(window.nativeResult.analysis.R.peakHz - 880) < 30;
              await InputSourceManager.teardownActiveSource();
            }
          } catch (err) { window.nativeResult = { attempted: true, name: err.name, reason: err.message }; }
        };
      });
      await capture.locator('#capture').click();
      try { await capture.waitForFunction(() => window.nativeResult, null, { timeout: 12000 }); result.nativeDisplay = await capture.evaluate(() => window.nativeResult); }
      catch { result.nativeDisplay = { attempted: true, reason: 'Native display chooser did not complete in headless Chromium' }; }
    }
    assert.deepEqual(pageErrors, []);
    if (option('report')) fs.writeFileSync(option('report'), JSON.stringify(result, null, 2) + '\n');
    console.log(JSON.stringify(result, null, 2));
  } finally { if (browser) await browser.close(); await new Promise(resolve => server.close(resolve)); }
})().catch(err => { console.error(err); process.exitCode = 1; });
