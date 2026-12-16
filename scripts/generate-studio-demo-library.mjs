import { execFileSync } from 'node:child_process';
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const rootArg = process.argv[2];
if (!rootArg) throw new Error('Usage: node scripts/generate-studio-demo-library.mjs <new-directory>');
const root = resolve(rootArg);
mkdirSync(root);

const glass = fileURLToPath(new URL('./generate-yamaha-fixture.mjs', import.meta.url));
execFileSync(process.execPath, [glass, root, 'initial', '--audio-only']);
execFileSync(process.execPath, [glass, root, 'rename']);
writeAbleton(join(root, 'Glass Harbor'), 'Glass Harbor', 120,
  ['01 Lead.wav', '02 Harmony.wav', '03 Pulse.wav'], 56);

const sessions = [
  { title: 'Blue Meridian', tempo: 106, rootNote: 45, notes: [0, 7, 12, 15, 14, 7, 5, 3] },
  { title: 'Afterlight', daw: 'fl', tempo: 121, rootNote: 48, notes: [0, 3, 7, 10, 12, 10, 7, 2] },
  { title: 'Night Signal', tempo: 137, rootNote: 42, notes: [0, 12, 7, 3, 10, 5, 7, 2] },
  { title: 'Soft Transit', daw: 'fl', tempo: 92, rootNote: 50, notes: [0, 5, 10, 12, 14, 10, 7, 5] },
  { title: 'Parallel Shore', tempo: 114, rootNote: 47, notes: [0, 7, 10, 15, 12, 10, 5, 3] },
];

const sampleRate = 24000;
const hz = note => 440 * 2 ** ((note - 69) / 12);
const sine = (freq, time) => Math.sin(2 * Math.PI * freq * time);
const soft = x => Math.tanh(x * 1.35) / 1.1;

function writeAbleton(project, title, tempo, stems, beats) {
  mkdirSync(join(project, 'Ableton Project Info'));
  const tracks = stems.map((file, id) => `      <AudioTrack Id="${id}">
        <Name><EffectiveName Value="${basename(file, '.wav')}" /></Name>
        <DeviceChain><MainSequencer><Sample><ArrangerAutomation><Events>
          <AudioClip Id="0" Time="0">
            <CurrentStart Value="0" /><CurrentEnd Value="${beats}" />
            <SampleRef><FileRef><RelativePathType Value="3" /><RelativePath Value="Stems/${file}" /></FileRef></SampleRef>
          </AudioClip>
        </Events></ArrangerAutomation></Sample></MainSequencer></DeviceChain>
      </AudioTrack>`).join('\n');
  const native = join(project, `${title}.als`);
  writeFileSync(native, gzipSync(`<?xml version="1.0" encoding="UTF-8"?>
<Ableton MajorVersion="5" MinorVersion="12.0_12049">
  <LiveSet>
    <Tracks>
${tracks}
    </Tracks>
    <MasterTrack><DeviceChain><Mixer><Tempo><Manual Value="${tempo}" /></Tempo></Mixer></DeviceChain></MasterTrack>
  </LiveSet>
</Ableton>
`));
  return native;
}

function writeFlStudio(project, title, tempo) {
  const version = Buffer.from('20.9.2.2963\0');
  const tempoEvent = Buffer.alloc(5);
  tempoEvent[0] = 156;
  tempoEvent.writeUInt32LE(tempo * 1000, 1);
  const events = Buffer.concat([Buffer.from([199, version.length]), version, tempoEvent]);
  const header = Buffer.alloc(22);
  header.write('FLhd');
  header.writeUInt32LE(6, 4);
  header.writeUInt16LE(96, 12);
  header.write('FLdt', 14);
  header.writeUInt32LE(events.length, 18);
  const native = join(project, `${title}.flp`);
  writeFileSync(native, Buffer.concat([header, events]));
  return native;
}

function writeWav(path, frames, sample, stamp) {
  const wav = Buffer.alloc(44 + frames * 4);
  wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(2, 22); wav.writeUInt32LE(sampleRate, 24); wav.writeUInt32LE(sampleRate * 4, 28);
  wav.writeUInt16LE(4, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40);
  for (let i = 0; i < frames; i++) {
    for (let channel = 0; channel < 2; channel++) {
      wav.writeInt16LE(Math.round(Math.max(-1, Math.min(1, sample(i / sampleRate, channel, i))) * 32767), 44 + i * 4 + channel * 2);
    }
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, wav);
  utimesSync(path, stamp, stamp);
}

for (const [index, session] of sessions.entries()) {
  const { title, tempo, rootNote, notes } = session;
  const project = join(root, title);
  const beat = 60 / tempo;
  const duration = beat * 24;
  const frames = Math.floor(duration * sampleRate);
  const stamp = (Date.now() - (index + 1) * 3_600_000) / 1000;
  const bass = time => {
    const phase = time % beat;
    const note = rootNote + [0, 3, 5, 7][Math.floor(time / (beat * 4)) % 4] - 12;
    return .24 * Math.min(1, phase * 80) * Math.exp(-3.5 * phase) * (sine(hz(note), phase) + .18 * sine(hz(note) * 2, phase));
  };
  const keys = (time, channel) => {
    const step = Math.floor(time / (beat / 2));
    const phase = time % (beat / 2);
    const note = rootNote + 12 + notes[step % notes.length];
    const frequency = hz(note) * (channel ? 1.002 : .999);
    return .19 * Math.min(1, phase * 95) * Math.exp(-10 * phase) * (sine(frequency, phase) + .27 * sine(frequency * 3, phase));
  };
  const drum = (time, _channel, i) => {
    const phase = time % beat;
    const step = Math.floor(time / beat);
    const half = time % (beat / 2);
    const noise = ((Math.imul(i ^ (i >>> 11), 1597334677) >>> 13) % 2001 - 1000) / 1000;
    const kick = .36 * Math.exp(-19 * phase) * sine(48 + 56 * Math.exp(-30 * phase), phase);
    const clap = step % 2 ? .1 * Math.exp(-21 * phase) * noise : 0;
    return kick + clap + .04 * Math.exp(-85 * half) * noise;
  };
  const mix = (time, channel, i, version) => {
    const section = Math.floor(time / (beat * 8));
    const melody = keys(time, channel);
    const echo = time > beat * .75 ? keys(time - beat * .75, 1 - channel) * .24 : 0;
    const fade = Math.min(1, time * 20, (duration - time) * 10);
    return fade * soft((section ? bass(time) : bass(time) * .35) + melody + echo
      + (section < 2 ? drum(time, channel, i) : drum(time, channel, i) * .55) + (version ? melody * .32 : 0));
  };
  const stemTracks = [
    ['01 Drums Stem.wav', drum], ['02 Bass Stem.wav', bass], ['03 Keys Stem.wav', keys],
  ];
  for (const [filename, part] of stemTracks) writeWav(join(project, 'Stems', filename), frames, part, stamp - 120);
  writeWav(join(project, 'Exports', `${title} Mix v1.wav`), frames, (t, c, i) => mix(t, c, i, 0), stamp - 1800);
  writeWav(join(project, 'Exports', `${title} Mix v2.wav`), frames, (t, c, i) => mix(t, c, i, 1), stamp);
  writeWav(join(project, 'Recordings', `${title} Keys Take 02.wav`), Math.floor(frames / 2), keys, stamp - 900);
  const native = session.daw === 'fl'
    ? writeFlStudio(project, title, tempo)
    : writeAbleton(project, title, tempo, stemTracks.map(([file]) => file), 24);
  utimesSync(native, stamp, stamp);
  if (index < 3) writeWav(join(root, 'References', `${title} Reference.wav`), frames, (t, c, i) => mix(t, c, i, 1) * .74, stamp - 1200);
}

console.log(`Studio demo library: ${root} (4 Ableton sessions, 2 FL Studio projects, original audio)`);
