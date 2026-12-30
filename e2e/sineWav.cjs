// One second of a 16-bit mono sine so Studio's audio analysis has real samples to read.
function sineWav(hz, seconds = 1, drive = 0.37) {
  const rate = 44100, frames = rate * seconds, data = Buffer.alloc(frames * 2);
  // drive above 1 clips at full scale, like an overdriven master.
  for (let i = 0; i < frames; i++) data.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(Math.sin(2 * Math.PI * hz * i / rate) * 32767 * drive))), i * 2);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(36 + data.length, 4); header.write('WAVE', 8); header.write('fmt ', 12);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22); header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34); header.write('data', 36); header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

module.exports = sineWav;
