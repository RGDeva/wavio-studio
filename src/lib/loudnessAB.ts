export interface LoudnessMetrics {
  lufs: number;
  peakDbfs: number;
  isSilent: boolean;
}

export interface GainMatchResult {
  gainA: number;
  gainB: number;
  trimDbA: number;
  trimDbB: number;
  deltaDb: number;
  targetLufs: number | null;
}

type Biquad = [b0: number, b1: number, b2: number, a1: number, a2: number];

function kWeighting(sampleRate: number): [Biquad, Biquad] {
  // Bilinear transforms of the BS.1770 reference stages, preserving the
  // specified 48 kHz response when measuring at other sample rates.
  const shelfK = Math.tan(Math.PI * 1681.974450955533 / sampleRate);
  const shelfQ = 0.7071752369554196;
  const shelfK2 = shelfK * shelfK;
  const a0 = 1 + shelfK / shelfQ + shelfK2;
  const vh = 10 ** (3.999843853973347 / 20);
  const vb = vh ** 0.4996667741545416;
  const shelf: Biquad = [
    (vh + vb * shelfK / shelfQ + shelfK2) / a0,
    2 * (shelfK2 - vh) / a0,
    (vh - vb * shelfK / shelfQ + shelfK2) / a0,
    2 * (shelfK2 - 1) / a0,
    (1 - shelfK / shelfQ + shelfK2) / a0,
  ];

  const highK = Math.tan(Math.PI * 38.13547087602444 / sampleRate);
  const highQ = 0.5003270373238773;
  const highK2 = highK * highK;
  const denom = 1 + highK / highQ + highK2;
  return [shelf, [1, -2, 1, 2 * (highK2 - 1) / denom, (1 - highK / highQ + highK2) / denom]];
}

function filter([b0, b1, b2, a1, a2]: Biquad) {
  let s1 = 0;
  let s2 = 0;
  return (x: number) => {
    const y = b0 * x + s1;
    s1 = b1 * x - a1 * y + s2;
    s2 = b2 * x - a2 * y;
    return y;
  };
}

const SURROUND = 1.41;
const CHANNEL_WEIGHTS: Record<number, readonly number[]> = {
  4: [1, 1, SURROUND, SURROUND], // Quad channel order in Web Audio.
  5: [1, 1, 1, SURROUND, SURROUND],
  6: [1, 1, 1, 0, SURROUND, SURROUND], // 5.1: exclude the LFE from loudness, not peak.
};
const lufs = (meanSquare: number) => -0.691 + 10 * Math.log10(meanSquare);
const absoluteGate = 10 ** ((-70 + 0.691) / 10);

export function measureIntegratedLufs(channels: Float32Array[], sampleRate: number): LoudnessMetrics {
  if (!channels.length || !Number.isFinite(sampleRate) || sampleRate <= 3364) {
    return { lufs: -Infinity, peakDbfs: -Infinity, isSilent: true };
  }
  const samples = Math.min(...channels.map(channel => channel.length));
  const hop = Math.round(sampleRate * 0.1);
  const blocks = new Float64Array(Math.max(0, Math.floor(samples / hop) - 3));
  const weights = CHANNEL_WEIGHTS[channels.length];
  const [shelf, highPass] = kWeighting(sampleRate);
  let peak = 0;

  for (const [index, channel] of channels.entries()) {
    const weight = weights?.[index] ?? 1;
    const pre = filter(shelf);
    const rlb = filter(highPass);
    const history = new Float64Array(4);
    let energy = 0;
    let cursor = 0;
    let rolling = 0;
    for (let i = 0; i < channel.length; i++) {
      const sample = Number.isFinite(channel[i]) ? channel[i] : 0;
      peak = Math.max(peak, Math.abs(sample));
      if (!weight || i >= samples || blocks.length === 0) continue;
      const value = rlb(pre(sample));
      energy += value * value;
      if ((i + 1) % hop === 0) {
        const slot = cursor % 4;
        rolling += energy - history[slot];
        history[slot] = energy;
        if (cursor >= 3) blocks[cursor - 3] += weight * rolling / (4 * hop);
        energy = 0;
        cursor++;
      }
    }
  }

  let total = 0;
  let count = 0;
  for (const block of blocks) {
    if (block > absoluteGate) { total += block; count++; }
  }
  const relativeGate = total / count / 10;
  total = 0;
  count = 0;
  for (const block of blocks) {
    if (block > absoluteGate && block > relativeGate) { total += block; count++; }
  }
  return { lufs: count ? lufs(total / count) : -Infinity, peakDbfs: 20 * Math.log10(peak), isSilent: !count };
}

export function computeGainMatch(a: LoudnessMetrics, b: LoudnessMetrics, enabled: boolean): GainMatchResult {
  const comparable = !a.isSilent && !b.isSilent && Number.isFinite(a.lufs) && Number.isFinite(b.lufs);
  const targetLufs = comparable ? Math.min(a.lufs, b.lufs) : null;
  const trimDbA = enabled && targetLufs !== null ? targetLufs - a.lufs : 0;
  const trimDbB = enabled && targetLufs !== null ? targetLufs - b.lufs : 0;
  return {
    gainA: 10 ** (trimDbA / 20),
    gainB: 10 ** (trimDbB / 20),
    trimDbA,
    trimDbB,
    deltaDb: comparable ? Math.abs(a.lufs - b.lufs) : 0,
    targetLufs,
  };
}
