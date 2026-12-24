/**
 * Masters for the Delivery Check receipt and the master delivery hint tests. Test-only. Built in
 * memory and measured by the real analyser, so the frozen receipt and the hint both come from
 * real header and loudness measurements, never from hand-typed numbers.
 */
import { analyzeMixBuffer, type MixAnalysis } from '../analysis';
import type { MixFileRow } from '../mixCheck';
import { wav, type Signal } from './wavFixture';

export const MASTER_DIR = '/Music/Glass Harbor/Bounces';
/** Mono, 16-bit and driven into clipping: fails channels, clipping and true peak for distribution. */
export const HOT_MASTER = 'Glass Harbor Master.wav';
/** Clean stereo at 22.05 kHz: fails only the sample rate. */
export const LOW_RATE_MASTER = 'Glass Harbor Master 22k.wav';
/** Clean 24-bit stereo that fades out: passes every distribution check. */
export const CLEAN_MASTER = 'Glass Harbor Master v2.wav';

/** A tone that starts at once and fades out over its last 0.4 s, so the edges are clean. */
const faded = (amplitude: number, seconds: number, sampleRate: number): Signal => (channel, frame) => {
  const fadeFrames = 0.4 * sampleRate, total = seconds * sampleRate;
  const gain = Math.min(1, Math.max(0, (total - frame) / fadeFrames));
  return amplitude * gain * Math.sin(2 * Math.PI * 1000 * frame / sampleRate + channel * 0.3);
};
const hot: Signal = (_channel, frame) => Math.max(-1, Math.min(1, 1.15 * Math.sin(2 * Math.PI * 440 * frame / 44_100)));

const buffers: Record<string, Buffer> = {
  [HOT_MASTER]: wav({ sampleRate: 44_100, channels: 1, bits: 16, seconds: 3, signal: hot }),
  [LOW_RATE_MASTER]: wav({ sampleRate: 22_050, channels: 2, bits: 24, seconds: 2, signal: faded(0.1, 2, 22_050) }),
  [CLEAN_MASTER]: wav({ sampleRate: 48_000, channels: 2, bits: 24, seconds: 2, signal: faded(0.1, 2, 48_000) }),
};

export const masterPath = (name: string) => `${MASTER_DIR}/${name}`;

export const masterRows: MixFileRow[] = Object.keys(buffers).map(name => ({
  id: `id-${name}`, file_path: masterPath(name), file_name: name, role: 'master', local_status: 'present', modified_at: '2026-12-20T10:00:00Z', project_id: 'gh',
}));

/** Each master measured once by the real analyser, by path. */
export async function measureMasters(): Promise<Record<string, MixAnalysis>> {
  const out: Record<string, MixAnalysis> = {};
  for (const [name, buffer] of Object.entries(buffers)) {
    const result = await analyzeMixBuffer(buffer);
    if (result.status !== 'verified') throw new Error(`${name}: ${result.reason}`);
    out[masterPath(name)] = result;
  }
  return out;
}

/** The check_delivery calls the frozen receipt was recorded from, before the hint existed. */
export const RECORDED_CALLS: Array<Record<string, string>> = [
  { projectId: 'gh', file: HOT_MASTER },
  { projectId: 'gh', file: HOT_MASTER, preset: 'distribution' },
  { projectId: 'gh', file: HOT_MASTER, preset: 'label' },
  { projectId: 'gh', file: HOT_MASTER, preset: 'mastering_handoff' },
  { projectId: 'gh', file: LOW_RATE_MASTER },
  { projectId: 'gh', file: CLEAN_MASTER },
  { projectId: 'gh', file: 'Not Indexed Master.wav' },
  { projectId: 'gh', file: HOT_MASTER, preset: 'spotify' },
];
