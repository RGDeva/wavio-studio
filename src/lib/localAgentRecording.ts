export async function startLocalAgentRecording(onLimit: () => void) {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
  let context: AudioContext | undefined;
  try {
    context = new AudioContext({ sampleRate: 16_000 });
    await context.resume();
    const source = context.createMediaStreamSource(stream);
    const processor = context.createScriptProcessor(1024, 1, 1);
    const mute = context.createGain();
    mute.gain.value = 0;
    const buffer = new Uint8Array(20 * 16_000 * 2);
    const pcm = new DataView(buffer.buffer);
    let bytes = 0;
    processor.onaudioprocess = event => {
      for (const sample of event.inputBuffer.getChannelData(0)) {
        if (bytes === buffer.length) break;
        pcm.setInt16(bytes, Math.round(Math.max(-1, Math.min(1, sample)) * 32767), true);
        bytes += 2;
      }
    };
    source.connect(processor);
    processor.connect(mute);
    mute.connect(context.destination);
    const timer = window.setTimeout(onLimit, 20_000);
    return () => {
      window.clearTimeout(timer);
      processor.onaudioprocess = null;
      source.disconnect();
      processor.disconnect();
      mute.disconnect();
      stream.getTracks().forEach(track => track.stop());
      void context?.close();
      return buffer.slice(0, bytes);
    };
  } catch (error) {
    stream.getTracks().forEach(track => track.stop());
    void context?.close();
    throw error;
  }
}
