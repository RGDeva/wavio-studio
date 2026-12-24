// A new in-memory WAV clock shifts pitch. Chromium's pitch-preserving
// transport then cancels that speed change and applies the session tempo.
export function previewWave(buffer: AudioBuffer, tempoRatio: number, semitones: number) {
  const { numberOfChannels: channels, length, sampleRate } = buffer;
  const clock = Math.round(sampleRate * 2 ** (semitones / 12));
  const rate = tempoRatio * sampleRate / clock;
  if (!Number.isInteger(semitones) || Math.abs(semitones) > 12 ||
      !(rate >= 0.5 && rate <= 4) || channels > 2 || buffer.duration > 30) {
    throw new Error('Unsupported preview');
  }
  const size = length * channels * 2;
  const bytes = new ArrayBuffer(size + 44);
  const view = new DataView(bytes);
  const tag = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i));
  };
  tag(0, 'RIFF');
  view.setUint32(4, size + 36, true);
  tag(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, clock, true);
  view.setUint32(28, clock * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  tag(36, 'data');
  view.setUint32(40, size, true);
  for (let channel = 0; channel < channels; channel++) {
    const pcm = buffer.getChannelData(channel);
    for (let i = 0; i < length; i++) {
      const value = Math.round(Math.max(-1, Math.min(1, pcm[i])) * 32767);
      view.setInt16(44 + 2 * (i * channels + channel), value, true);
    }
  }
  return { bytes, rate };
}

export async function preparePreview(data: ArrayBuffer, tempoRatio: number, semitones: number) {
  if (data.byteLength > 16 * 1024 * 1024) throw new Error('Sample too large');
  const decoder = new OfflineAudioContext(2, 1, 48000);
  const decoded = await decoder.decodeAudioData(data);
  const { bytes, rate } = previewWave(decoded, tempoRatio, semitones);
  const url = URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }));
  const audio = new Audio(url);
  audio.preservesPitch = true;
  audio.defaultPlaybackRate = audio.playbackRate = rate;
  return {
    audio,
    dispose() {
      audio.onended = audio.onerror = null;
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      URL.revokeObjectURL(url);
    },
  };
}
