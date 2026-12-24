/**
 * Delivery references for Mix Check.
 *
 * These are platform loudness-normalisation references, not rules: a platform
 * plays a track louder or quieter to land near its reference, and listeners can
 * switch that off. A mix does not fail by missing them. Values are as each
 * platform published them; check the source before quoting one to a client,
 * because platforms change these.
 */
import type { MixAnalysis } from './analysis';

export type TargetId = 'spotify' | 'apple_music' | 'youtube' | 'tidal' | 'amazon_music' | 'ebu_r128' | 'loud_master';

export interface DeliveryTarget {
  id: TargetId;
  name: string;
  /** Integrated loudness the platform normalises to. Null when there is no normalisation reference. */
  integratedLufs: number | null;
  /** Highest true peak the platform recommends for delivered masters. */
  truePeakDbtp: number | null;
  /**
   * What happens to a track quieter than the reference:
   *   headroom  turned up only as far as its peaks allow (no limiter)
   *   never     not turned up at all
   *   n/a       no normalisation
   */
  quieterTracks: 'headroom' | 'never' | 'n/a';
  /** Where the numbers come from, in a sentence a producer can check. */
  source: string;
  /** Extra context that belongs on every receipt for this target. */
  note?: string;
  /** Words a producer uses for this target. */
  aliases: string[];
}

export const DELIVERY_TARGETS: Readonly<Record<TargetId, DeliveryTarget>> = {
  spotify: {
    id: 'spotify', name: 'Spotify', integratedLufs: -14, truePeakDbtp: -1, quieterTracks: 'headroom',
    source: 'Spotify for Artists, "Loudness normalization": plays tracks at about -14 LUFS integrated by default and recommends a true peak below -1 dBTP (-2 dBTP for masters louder than -14 LUFS).',
    note: 'Listeners can pick Loud (-11 LUFS) or Quiet (-19 LUFS), or switch normalisation off.',
    aliases: ['spotify'],
  },
  apple_music: {
    id: 'apple_music', name: 'Apple Music', integratedLufs: -16, truePeakDbtp: -1, quieterTracks: 'headroom',
    source: 'Apple Digital Masters guidance and Sound Check: Sound Check plays tracks at about -16 LUFS; Apple recommends a true peak below -1 dBTP.',
    note: 'Sound Check is a listener setting.',
    aliases: ['apple music', 'apple', 'itunes'],
  },
  youtube: {
    id: 'youtube', name: 'YouTube', integratedLufs: -14, truePeakDbtp: -1, quieterTracks: 'never',
    source: 'YouTube playback normalisation, as observed and widely reported: about -14 LUFS, louder uploads turned down, quieter uploads left as they are.',
    aliases: ['youtube', 'youtube music', 'yt'],
  },
  tidal: {
    id: 'tidal', name: 'Tidal', integratedLufs: -14, truePeakDbtp: -1, quieterTracks: 'never',
    source: 'Tidal loudness normalisation: about -14 LUFS, louder tracks turned down.',
    aliases: ['tidal'],
  },
  amazon_music: {
    id: 'amazon_music', name: 'Amazon Music', integratedLufs: -14, truePeakDbtp: -2, quieterTracks: 'never',
    source: 'Amazon Music loudness normalisation, as widely reported: about -14 LUFS, with -2 dBTP commonly recommended.',
    aliases: ['amazon music', 'amazon'],
  },
  ebu_r128: {
    id: 'ebu_r128', name: 'EBU R128 broadcast', integratedLufs: -23, truePeakDbtp: -1, quieterTracks: 'n/a',
    source: 'EBU R128: programme loudness -23 LUFS (plus or minus 1 LU for live), maximum true peak -1 dBTP.',
    note: 'A broadcast delivery spec, not a streaming platform.',
    aliases: ['ebu', 'ebu r128', 'r128', 'broadcast', 'tv'],
  },
  loud_master: {
    id: 'loud_master', name: 'loud master (club or CD)', integratedLufs: null, truePeakDbtp: null, quieterTracks: 'n/a',
    source: 'No standard. Club and CD masters in loud genres are often around -9 to -6 LUFS integrated; that is common practice, not a target.',
    note: 'Streaming platforms will turn a master this loud down, so extra loudness does not survive normalisation.',
    aliases: ['club', 'cd', 'loud', 'loud master', 'dj', 'vinyl'],
  },
};

/** Resolves "Spotify", "apple" or "club" to a target. Null when Wavi does not know the name. */
export function resolveTarget(name: string): DeliveryTarget | null {
  const wanted = name.trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
  return Object.values(DELIVERY_TARGETS).find(target => target.id.replace(/_/g, ' ') === wanted || target.aliases.includes(wanted)) ?? null;
}

export const KNOWN_TARGET_NAMES = 'Spotify, Apple Music, YouTube, Tidal, Amazon Music, EBU R128 broadcast or a loud club/CD master';

const one = (value: number) => (Math.round(value * 10) / 10).toFixed(1).replace(/^-0\.0$/, '0.0');
const signed = (value: number) => `${value > 0 ? '+' : ''}${one(value)}`;

export interface TargetOutcome {
  /** Plain sentence: what the platform will do to playback level. */
  playback: string;
  /** Plain sentence about peaks against the platform's recommendation, or null when there is nothing to say. */
  peaks: string | null;
  /** Gain the platform applies, in dB (negative turns down). Null when not computable. */
  gainDb: number | null;
}

/**
 * What a platform will do with this file, from the measurements alone. It says
 * nothing about how the mix sounds.
 */
export function targetOutcome(analysis: MixAnalysis, target: DeliveryTarget): TargetOutcome {
  const integrated = analysis.loudness.integratedLufs;
  const truePeak = analysis.peaks.truePeakDbtp;
  const peakLimit = target.truePeakDbtp;
  const peaks = peakLimit === null || truePeak === null ? null
    : truePeak > peakLimit
      ? `True peak is ${signed(truePeak)} dBTP, above the ${one(peakLimit)} dBTP ${target.name} recommends; lossy encoding can clip peaks this high.`
      : `True peak is ${signed(truePeak)} dBTP, within the ${one(peakLimit)} dBTP ${target.name} recommends.`;
  if (integrated === null) {
    return { playback: `Loudness could not be measured (${analysis.loudness.unavailableReason ?? 'no gated audio'}), so Wavi cannot say what ${target.name} will do.`, peaks, gainDb: null };
  }
  if (target.integratedLufs === null) {
    const playback = integrated > -10
      ? `At ${one(integrated)} LUFS this is in loud-master territory. ${target.note ?? ''}`.trim()
      : `At ${one(integrated)} LUFS this is quieter than typical loud club or CD masters. That is a choice, not a fault.`;
    return { playback, peaks, gainDb: null };
  }
  const delta = target.integratedLufs - integrated;
  if (Math.abs(delta) < 0.5) {
    return { playback: `At ${one(integrated)} LUFS this is already at ${target.name}'s ${one(target.integratedLufs)} LUFS reference; it will play at about the same level.`, peaks, gainDb: 0 };
  }
  if (delta < 0) {
    return { playback: `${target.name} will turn this down about ${one(-delta)} dB (${one(integrated)} LUFS measured, ${one(target.integratedLufs)} LUFS reference).`, peaks, gainDb: delta };
  }
  if (target.quieterTracks === 'never') {
    return { playback: `${target.name} does not turn quieter tracks up, so this will play about ${one(delta)} dB below its ${one(target.integratedLufs)} LUFS reference (${one(integrated)} LUFS measured).`, peaks, gainDb: 0 };
  }
  if (target.quieterTracks === 'n/a') {
    return { playback: `This is ${one(delta)} LU below the ${one(target.integratedLufs)} LUFS ${target.name} reference (${one(integrated)} LUFS measured).`, peaks, gainDb: null };
  }
  // Turned up only as far as the peaks allow, so it stays under the platform's peak ceiling.
  const headroom = truePeak === null || peakLimit === null ? delta : Math.max(0, peakLimit - truePeak);
  const lift = Math.min(delta, headroom);
  const playback = lift >= delta - 0.05
    ? `${target.name} will turn this up only if loudness normalisation allows: about ${one(delta)} dB here, since the peaks leave room (${one(integrated)} LUFS measured, ${one(target.integratedLufs)} LUFS reference).`
    : `${target.name} will turn this up only if loudness normalisation allows: the peaks leave room for about ${one(lift)} of the ${one(delta)} dB, so it will play about ${one(delta - lift)} dB below its reference (${one(integrated)} LUFS measured).`;
  return { playback, peaks, gainDb: lift };
}
