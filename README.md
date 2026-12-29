# Auralprint

Offline-capable audio analysis, playback, visualization, and recording. Spectral analysis drives the visualizers.

**Current public release:** Release 5 / Build 116 (`v0.1.16`), preset schema 16. [Canonical portable HTML](docs/Canon/0.1.16/auralprint_0.1.16.html); [acceptance and platform qualifications](ROADMAP.md#build-116-simulation-world-camera-and-projection).

**Math overhaul branch** builds from the immutable Build 116 base. New local builds use [sample-clocked PCM analysis](#sample-clocked-pcm-analysis) by default. The old analyzer is deprecated. Existing Scene files and links retain their configuration. Their visual response can change on this branch. The archived HTML and public release have their original behavior.

- [ROADMAP](ROADMAP.md): current scope, future builds, acceptance gates and deferrals.
- [AGENTS](AGENTS.md): binding architecture and development contracts.
- [Build 115 history](docs/development/build-115.md) and [Build 116 history/contract](docs/development/build-116.md): engineering decisions, chronology and evidence.
- [Changelog](docs/Canon/changelog.md) and [Build 115 release comparison](docs/development/build-115-release-delta.md): release differences and historical internal-build comparisons.

<a id="developer-and-agent-bootstrap"></a>

## Developer bootstrap

Requires **Node 24** and **Python 3.12**. Run sequentially from the repository root:

```sh
npm ci
npm test
npm run build
python scripts/verify_distribution.py
npm run test:browser
npm run test:browser:editing
npm run test:browser:presets
node scripts/validate-116-candidate.cjs
node scripts/validate-116-accessibility.cjs
```

Do not run test and build concurrently: tests temporarily rename build directories.

Before the native browser checks, install Playwright's matching Chromium headless shell and required platform dependencies. Ubuntu CI uses `npx playwright install --with-deps chromium --only-shell`; local installations need the browser and dependencies appropriate to their OS. Commands and CI setup are defined in [package.json](package.json) and the [CI workflow](.github/workflows/ci.yml).

Build outputs:

- **Portable:** `dist/auralprint_<version-without-leading-v>.html`, derived from the root [version](version) file (this checkout: `dist/auralprint_0.1.16.html`); application JS/CSS and favicon embedded. The immutable [Release 5 / Build 116 HTML](docs/Canon/0.1.16/auralprint_0.1.16.html) is archived separately.
- **Hosted (official site only):** deploy the contents of `dist/hosted/` at `https://auralprint.idiw.net/`. Includes `index.html`, favicon/touch icons, `site.webmanifest` and the versioned OG preview in `og/`. The build emits package-local icon links, an official-origin manifest launch/scope, and absolute canonical, Open Graph and X/Twitter metadata from `src/assets/branding/hosted-site.json`. Other hosting origins or subdirectories require editing that branding configuration and the hosted manifest's launch/scope assumptions.

`npm run watch` watches JS/CSS, the HTML template, root `version`, and branding inputs. Build and watch share the distribution contract. CI runs Node tests, build and distribution verification on Ubuntu and Windows; the three standard Chromium browser checks and focused Queue/Trace and accessibility checks are mandatory on Ubuntu. Chromium CI uses local HTTP and does not certify Windows browser interaction, Firefox, Safari, physical devices, native audio permissions, direct `file://` operation or offline launch.

The portable file is designed to run without adjacent assets. Direct local-file usage has owner-reported browser coverage, but fully network-disabled operation remains an open acceptance check. Hosted packaging does not provide a service worker or offline caching. When preparing a new release, replace the version-specific OG artwork and update the `image`/`image_alt` entries in the hosted-site configuration; the assembler updates the HTML automatically.

### Sample-clocked PCM analysis

File, Mic and Stream use the same pre-volume tap. A zero-output AudioWorklet passes complete 512-frame packets directly to one worker. The Orbs, Spectral Ring and Analysis panel read its latest view. No URL switch is required. Playback volume and mute remain separate from analysis. The File recorder still follows playback gain.

- **Levels** use a 20 ms rectangular window every 10 ms at the actual AudioContext rate. Stereo Center is always `(L + R) / 2`. Opposite samples cancel and a hard pan contributes half its amplitude to Center. Confirmed mono supplies Center and mirrors it for L/R visuals. Signed correlation is unavailable with a silent side or a single input plane.
- **Spectrum** uses the selected FFT size, a periodic Blackman window and a quarter-window hop. At 48 kHz the default 8,192 samples need 170.67 ms with a 42.67 ms hop. Full-channel Orbs can respond while the first spectrum fills. The Ring waits for complete spectral support.
- **Band Inspector** ranks Center by instantaneous integrated power in PCM². The worker normalizes one-sided density by sample rate and window energy, then divides each bin's power across overlapping Hz intervals. DC and Nyquist keep their full power. An asterisk marks bands narrower than one bin. Adjacent bands can share unresolved energy. Silence has no winner and equal maxima are reported as a tie.
- **Visual response** uses RMS times the existing RMS gain for Orbs with no band targets. Targeted Orbs average the displayed values of their selected channel’s bands. The Ring and Inspector bars use Center. The fixed band scale runs from −90 to 0 dB relative to RMS 1. Silence and values below the floor give zero. A band at 0.01 RMS (−40 dB) uses 71% of the range. Above −30 dB the display compresses 3:1 to preserve differences between loud peaks. Values at or above unit RMS fill the bar. Raw power still determines dominance, even when two bars are full.
- **Smoothing** applies to the square root of each band’s power before conversion to dB. A hop of `h` samples retains `smoothingTimeConstant ** (60 * h / sampleRateHz)` of the preceding visual amplitude. Rendering speed does not advance it. The display scale and smoothing leave power, preset schemas, frequency edges, IDs and palette choices unchanged.

The engine reserves 350 ms of PCM rounded up to complete packets. At 48 kHz that is 33 stereo packets (132 KiB of sample storage). The display keeps its shorter freshness limit of 160 ms rounded up to packets plus the relevant hop. A late worker can catch up while old values are withheld. Playback continues independently.

After a slow draw, the first worker reply can already be too old to use. On the first expired PCM level or spectrum, the app leaves the canvas alone, lets one browser refresh pass and samples again. If the reply is still late, the Ring disappears and dominant color falls back to the Scene’s fixed color. While results remain expired, the app draws on alternate refreshes to give incoming replies time to arrive. Fresh results restore normal scheduling. Silence, initial FFT warmup, detected gaps and source interruptions bypass the retry. No expired result drives a new particle.

Capture begins when buffer ownership arrives. An overrun drops analysis input and resets overlap. A valid window must lie entirely after the gap. A seek, pause, source change or interruption ends the run. Incomplete tails are discarded. Trailing loss can remain unknown without a later packet.

**Deprecated compatibility path.** Use `?ap116Engine=legacy` before any fragment to compare the former AnalyserNode response. Contexts with no AudioWorklet also use this labeled compatibility path. Neither path runs alongside the other. A stalled worker, blocked module or processing error reports the interruption without substituting legacy scores. Reload without the flag to return to the default. The flag is outside Scene presets, but copied URLs can retain the query.

**Developer checks.** The optional `?ap116Levels=1` exposes read-only level data and copied spectral metadata through `window.ap116Levels`. Inspect `status`, `measurement.valid`, `ageFrames`, `spectrumAgeFrames` and the two separate half-open context-frame intervals. `dropped` counts pool loss and `measurement.missingFrames` includes all detected holes. `highWater` is the maximum number of slots in use at send time. This switch controls diagnostics only.

After building, run `node scripts/validate-116-levels.mjs` for default routing, the two-tone counterexample, channel and recorder ownership, forced stalls and offline control renders. Run `node scripts/validate-stream-stereo.cjs` to check stereo routing and the Inspector response to a quiet generated Stream. Use `node scripts/validate-116-math.mjs` and `node scripts/validate-stream-stereo.cjs --engine=legacy` to replay the deprecated behavior. The live checks include repeated seeks, File auto-advance, worker shutdown and denied or missing capture APIs. Run `node scripts/validate-live-source-ownership.cjs` and `node scripts/validate-transport-ownership.cjs` for delayed Mic, Stream and File operations. These use generated input.

For a serial comparison after building, run `node scripts/validate-116-engine.mjs > comparison.json` with other workloads stopped. The check reads the archived Build 116 HTML and verifies its SHA-256. For a sparse checkout set `AP_116_BASELINE` to an exact copy. Set `AP_CHROMIUM_PATH` to use a local Chromium executable. Set `AP_RECORDINGS` to an empty directory to retain the test WebMs. The script refuses to overwrite recordings.

The default two rounds alternate release and PCM order for six cases, including recording. The first round also checks legacy rollback. Set `AP_REPEATS` to increase replication. Each trial times three seconds of the same stereo File, checks the re-shared Scene, counts analyzers and workers, and verifies teardown. The report gives callback times, frame intervals and aggregate Chromium CPU seconds per elapsed second. A changed process set yields no CPU estimate. PCM checks keep the timed endpoint and require an observation from the same run covering that boundary. A stale endpoint still fails even if the counters later show full coverage. A failed gate exits nonzero and leaves the report available. These short samples cannot establish physical playback timing, permissions or performance on another device.

## Sharing in Build 116

**Copy Share Link** writes a compact schema-16 link using native DEFLATE (`#z=`) when compression and decompression work. It shares the authored Scene view. If compression is unavailable, it writes an uncompressed schema-16 link (`#p=`) and explains the fallback. If clipboard access fails, copy the complete link from the address bar.

Opening a compressed link requires working native DEFLATE decompression. Unsupported browsers retain the active Scene and show an explanation; an uncompressed link is the compatibility option. Schemas 2–13 retain their decoding meanings. Experimental schemas 14/15 are reserved and rejected without changing the Scene. Older builds cannot read schema 16. Link length depends on the Scene and the sharing service's limits.

See [116E protocol, measurements, reproducible checks and owner device matrix](docs/development/build-116.md#116e-compact-presets). Optional Firefox/WebKit checks remain separate from mandatory Chromium CI.

<a id="build-115--v0115-visualizer-architecture--orb-overhaul-v1"></a>

## Current capabilities

The public Build 116 release retains:

- **Playback and analysis:** File, permission-gated Mic and Stream sources; a multi-file queue with picker/drop, navigation, remove/clear, shuffle/repeat and waveform seeking. Analysis offers L/R/C channels, a 256-band default, five distributions and Nyquist-aware frequency limits.
- **Visualizers:** a singleton Spectral Ring and zero, one or many stable-ID Orbs with independent channel/band targets, motion, response, particles, Trace, position, color and designed phase. Add, duplicate, remove and edit Orbs; Bulk Edit applies to all Orbs with mixed-value awareness. Scene appearance owns shared colors and palette.
- **Resources and presets:** configurable particle emission/retention limits and placement spacing; URL sharing and supported legacy preset migration. Scene presets contain configuration; queue, playback position, recording sessions and live-input permissions remain runtime state. Build 116 additionally provides the world and authored Camera behavior below.

## Using Auralprint

Load audio in **File**, or select **Mic** / **Stream** with browser permission. **Audio** controls sources and playback; **Queue** controls the playlist; **Analysis** owns spectral configuration; **Visualizers** owns Orbs and the Spectral Ring; **Settings** owns Scene appearance, particle resources and presets; **Record** owns capture. Build 116 adds **Camera** for live view and authored Scene view actions. **H** hides/restores panels outside text inputs; **Space** pauses visual motion/emission while analysis and particle aging continue. **Reset Visuals** applies designed Orb phases and clears trails.

In Build 116, Tab to the playback-position scrubber to seek with arrows (5 seconds, or 30 with Shift), Home or End. Queue rows have separately focusable Play and Remove buttons. These controls were corrected after RC #1 in PR #101.

**Waveforms:** Audio → Waveforms has optional 4/8/15-minute stereo-equivalent workload profiles, separate encoded-input and estimated-PCM admission limits, and manual generation. Playback does not require waveform preparation. These limits do not bound total browser memory.

**Recording:** choose a browser-supported WebM/MP4 format, frame rate and optional source audio. Start capture, then Stop and download the latest export. Record → Settings defaults to **Balanced** (five-minute automatic Stop, encoded-data admission limits). **Custom** allows independent Off settings; **Unrestricted** disables application size, chunk and duration restrictions. Neither mode eliminates browser/device limits. Recording settings persist locally, outside Scene presets. Cancel Current Capture preserves the previous successful export.

Firefox does not supply shared-display audio for Stream mode; Stream requires an audio track and rejects video-only sessions. File and Mic are separate workflows. Browser/codec support and native permissions vary; see the [release qualifications](ROADMAP.md#build-115-release-acceptance-and-qualifications).

## Queue and Trace in Build 116

Settings → Source Behavior offers **Clear File Queue when switching sources**, off by default. It clears only after an accepted File-to-Mic/Stream switch; failed, cancelled or superseded requests and intervening Queue changes preserve files. The choice is saved in Scene presets; Queue contents remain runtime-only.

Individual and Bulk Orb Trace editors offer **Fade Length** in whole segments: **0 / Off** (default) preserves the established continuous stroke; **1–20** fades that many oldest visible drawable segments toward the Scene background, using the available count for short histories. Mixed Bulk values remain unchanged until edited. The twenty-segment limit is a feature bound, not a frame-rate guarantee.

## Camera in Build 116

Build 116 separates the simulation world from the viewport. Settings → **Simulation World** dimensions define Orb/Ring reference geometry, **not** clipping/collision bounds; particle placement spacing uses world units independently of viewport/DPR. Camera movement changes the view, preserving simulation and retained history; marks retain CSS-screen sizing.

The live performance view is separate from the authored Scene viewpoint. **Save Current View as Scene View** explicitly persists the live pose into the Scene; **Restore Scene View** stops input and restores that authored view to the live camera. **Copy Share Link** serializes the authored Scene, including its saved viewpoint; live navigation never implicitly saves or shares its current pose.

Enable camera mode for drag-to-pan and pointer-centered wheel zoom. On the canvas, one finger pans; two fingers pan, pinch to zoom and twist the visible scene in the fingers' direction. The world point beneath their midpoint follows that midpoint; lifting either finger continues one-finger pan. With canvas keyboard focus, hold WASD/QE to move/turn and Shift to boost; **C** resets to the factory view and **F** performs a one-shot world/composition fit while preserving rotation. Slow visible frames retain held input. Camera mode and keyboard focus are distinct from panel visibility: hiding Camera preserves mode/view, while losing canvas focus stops input. Mode, movement speeds, input state and panel state remain runtime-only. See the [touch contract](docs/development/build-116.md#camera-touch-completion) and [authored-view contract](docs/development/build-116.md#116d-authored-scene-camera) for implementation detail and [ROADMAP](ROADMAP.md#build-116-simulation-world-camera-and-projection) for pending acceptance.

<a id="build-113--v0113-release-3--shipped---canonical-recording--capture"></a>

## Canonical release history

| Public release | Build / version | Accepted artifact | Changes |
| --- | --- | --- | --- |
| 1 | 110 / `v0.1.10` | [HTML](docs/Canon/0.1.10/index.html) | Legacy baseline |
| 2 | 111 / `v0.1.11` | [HTML](docs/Canon/0.1.11/index.html) | [Changelog](docs/Canon/changelog.md#v110--v111) |
| 3 | 113 / `v0.1.13` | [HTML](docs/Canon/0.1.13/auralprint_0.1.13.html) | [Changelog](docs/Canon/changelog.md#v112--v113) |
| 4 | 115 / `v0.1.15` | [HTML](docs/Canon/0.1.15/auralprint_0.1.15.html) | [Changelog](docs/Canon/changelog.md#v114--v115-release-4--build-115) |
| 5 (current) | 116 / `v0.1.16` | [HTML](docs/Canon/0.1.16/auralprint_0.1.16.html) | [Changelog](docs/Canon/changelog.md#v115--v116-release-5--build-116) |

Builds [112](docs/Canon/changelog.md#v111--v112) and [114](docs/Canon/changelog.md#v113--v114) shipped internally, without additional public releases. Public Release 3 → 4 includes the internal Build 114 Mic/Stream work as well as Build 115.

For the `v0.1.xx` series, Build = `100 + xx`; letter suffixes identify development revisions. A Release is a published public bundle and may skip internal builds. Shipped builds and published preset contracts are immutable; [schema changes require versioning and migration](AGENTS.md#21-schema-discipline).
