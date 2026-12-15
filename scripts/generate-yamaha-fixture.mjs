import fs from 'node:fs';
import path from 'node:path';

const [root, mode = 'initial'] = process.argv.slice(2);
if (!root || !['initial', 'overwrite', 'rename'].includes(mode)) {
  throw new Error('Usage: node scripts/generate-yamaha-fixture.mjs <directory> [initial|overwrite|rename]');
}

const name = 'Glass Harbor';
const rate = 48_000;
const duration = 28;
const bpm = 120;
const frames = rate * duration;
const notes = [69, 72, 76, 74, 67, 72, 74, 76];
const sine = (hz, t) => Math.sin(2 * Math.PI * hz * t);
const hz = note => 440 * 2 ** ((note - 69) / 12);
const envelope = (t, length) => Math.min(1, t / .025, Math.max(0, (length - t) / .08));
const lead = (t, alternate = false) => {
  const step = Math.floor(t * 2);
  const phase = t - step / 2;
  const frequency = hz(notes[step % notes.length] + (alternate ? 5 : 0));
  const voiceTime = phase + .00023 * sine(5.2, phase);
  return .35 * envelope(phase, .5) * (
    .7 * sine(frequency, voiceTime) + .22 * sine(frequency * 2, voiceTime) + .08 * sine(frequency * 3, voiceTime)
  );
};
const harmony = t => t < 1 ? 0 : .18 * envelope(t % .5, .5) * sine(hz(notes[Math.floor(t * 2) % notes.length] + 7), t % .5);
const pulse = t => .14 * Math.exp(-26 * (t % .5)) * sine(65, t % .5);

function wav(sample) {
  const bytes = Buffer.alloc(44 + frames * 4);
  bytes.write('RIFF'); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(2, 22);
  bytes.writeUInt32LE(rate, 24); bytes.writeUInt32LE(rate * 4, 28);
  bytes.writeUInt16LE(4, 32); bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36); bytes.writeUInt32LE(frames * 4, 40);
  for (let frame = 0; frame < frames; frame++) {
    const t = frame / rate;
    for (let channel = 0; channel < 2; channel++) {
      const value = Math.round(Math.max(-1, Math.min(1, sample(t, channel))) * 32767);
      bytes.writeInt16LE(value, 44 + frame * 4 + channel * 2);
    }
  }
  return bytes;
}

function midi() {
  const track = [0, 0xff, 0x51, 3, 0x07, 0xa1, 0x20, 0, 0xff, 0x58, 4, 4, 2, 24, 8];
  for (let beat = 0; beat < duration * 2; beat++) {
    const note = notes[beat % notes.length];
    track.push(0, 0x90, note, 90, 0x83, 0x60, 0x80, note, 0);
  }
  track.push(0, 0xff, 0x2f, 0);
  const header = Buffer.from('4d546864000000060000000101e04d54726b00000000', 'hex');
  header.writeUInt32BE(track.length, 18);
  return Buffer.concat([header, Buffer.from(track)]);
}

const project = path.join(root, name);
const stems = [
  ['01 Lead.wav', t => lead(t)],
  ['02 Harmony.wav', harmony],
  ['03 Pulse.wav', pulse],
];
if (mode === 'initial') {
  for (const folder of ['Exports', 'Stems', 'MIDI', 'Private']) fs.mkdirSync(path.join(project, folder), { recursive: true });
  for (const [file, sample] of stems) fs.writeFileSync(path.join(project, 'Stems', file), wav(sample));
  fs.writeFileSync(path.join(project, 'MIDI', 'Glass Harbor Lead.mid'), midi());
  fs.writeFileSync(path.join(project, 'Private', 'Unreleased Alternate Take.wav'), wav(t => lead(t, true)));
  const tracks = stems.map(([file]) => `  <TRACK
    NAME "${file.slice(0, -4)}"
    <ITEM
      POSITION 0
      LENGTH ${duration}
      <SOURCE WAVE
        FILE "Stems/${file}"
      >
    >
  >`).join('\n');
  fs.writeFileSync(path.join(project, `${name}.rpp`), `<REAPER_PROJECT 0.1 "7.0" 0
  TEMPO ${bpm} 4 4
${tracks}
>\n`);
}

const target = path.join(project, 'Exports', mode === 'rename' ? 'Mix v2.wav' : 'Mix.wav');
fs.writeFileSync(target, wav((t, channel) => lead(t) + pulse(t) + (mode === 'initial' ? 0 : harmony(t) * (channel ? .68 : 1))));
console.log(target);
