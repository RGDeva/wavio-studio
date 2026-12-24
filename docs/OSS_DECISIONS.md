# Open-source decisions

## Sample audition — defer Signalsmith Stretch

Evaluated the official web build `signalsmith-stretch@1.3.2` (MIT per npm,
published 2025-06-27, 232,286 bytes unpacked, no runtime dependencies or
model weights). Inspected an unpacked tarball only. Not installed, vendored
or shipped. Recheck upstream licence, maintenance and advisories before any
future adoption; no security clearance or memory comparison is claimed.

Linux Electron 31.7.7, isolated fixture, Studio's packaged script and media
directives. Both adapters were given the same generated 4-second, 48 kHz
mono WAV inputs. Target: 120 → 123 BPM and +3 semitones.

| Input | Expected pitch | Native playback FFT peak | Signalsmith |
| --- | ---: | ---: | --- |
| 440 Hz | 523.25 Hz | 524.41 Hz | worklet blocked |
| 220 Hz | 261.63 Hz | 260.74 Hz | worklet blocked |

Signalsmith initialized 0/2 times. Its JS creates a blob module for
`audioWorklet.addModule`; `script-src 'self' 'unsafe-inline'` rejected it
with AbortError before processing. Do not relax the policy for audition.
Revisit a self-hosted worklet with a reviewed WASM policy before comparing
audio quality or CPU costs.

Native preview played 2/2. Decode into an offline 48 kHz context, encode
an in-memory 16-bit WAV with the pitch-adjusted clock and compensate with
pitch-preserving HTML audio playback rate. Measure via MediaElementSource
and a 16,384-point AnalyserNode (2.93 Hz/bin). Media duration divided by
playback rate was 3.90244 s for both, not a wall-clock drift measurement.
This is a bounded preview, not an export-quality render. Drag uses the
unchanged original, never the preview.
