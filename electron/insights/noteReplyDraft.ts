/**
 * Reply draft: the answer behind "Draft a reply to Maya's note", "Write back to Maya" and "Help me reply
 * to Maya on Glass Harbor".
 *
 * Read-only, and it sends nothing. It asks note_followup (noteFollowup.ts) for the collaborator's newest
 * open note and, when Studio can measure one, the comparison around it, then words a short reply in the
 * producer's voice from those facts only:
 *   - It states the measured loudness (or true peak) difference over the stretch around the note, by
 *     render name, and asks the collaborator to listen. It never says which instrument changed and never
 *     says the note is fixed or resolved: Wavi measures the whole mix.
 *   - The only words about the music that are not measurements are the collaborator's own, quoted, in a
 *     neutral question ("What do you think about “vocal too loud in the chorus” now?"). It never asks
 *     "does that fix it": the measurement can go the wrong way or show no change, and Wavi does not know
 *     what the producer changed. A paraphrase ("if the vocal sits better") would put words in her mouth
 *     that Wavi cannot stand behind.
 *   - When note_followup's caveats say the number itself may not be the mix (a mono and a stereo render,
 *     which alone moves loudness by about 3 LU, or renders of different lengths, where the same time may
 *     be different music), the draft states no number: it says a newer render exists and the producer
 *     will send it, and the number stays in the evidence for the producer. A format change of sample rate
 *     or bit depth alone, and a newer render that could not be read, do not change what was measured, so
 *     the number stays in the draft with those caveats in the evidence.
 *   - With no comparison it offers a plain acknowledgement that says no newer render has been compared,
 *     and the evidence carries note_followup's reason.
 *   - note_followup's caveat sentences (format, channels, length, unreadable renders) stay out of the
 *     draft, which goes to the collaborator, and are listed in the evidence for the producer before they
 *     send it.
 *
 * Studio has no endpoint that replies to a published review note (Room thread replies are a different
 * system with their own composer), so the receipt says so plainly: "Draft only. Wavi didn't send it."
 * Names only, never paths or checksums, in the draft and in the whole receipt.
 */
import { noteClock, shortText } from '../collabNotes/noteInsight';
import { LOUDNESS_SAME_LU, TRUE_PEAK_SAME_DB } from '../mixCheck/mixVersions';
import { noteFollowup, type FollowupFacts, type NoteFollowupDeps, type SelectedNote } from './noteFollowup';
import { caveatTags } from './followupHint';

export const NOT_SENT = 'Draft only. Wavi didn\u2019t send it.';
const NO_ENDPOINT = 'Wavi has no way to reply to a published review note; copy the draft and send it yourself.';
const NOT_CLAIMED = 'Wavi measures the whole mix, so the draft does not say which instrument changed or that the note is fixed.';

type Failure = { status: 'not_found' | 'unavailable' | 'ambiguous' | 'denied'; reason: string; evidence?: string[] };
export type ReplyDraft = { summary: string; evidence: string[]; draft: string; collaborator: string;
  /** The newer render the draft talks about, when it measured one, so a send package never pairs it with another file. */
  measuredFileName?: string };

const one = (value: number) => (Math.round(value * 10) / 10).toFixed(1);
/** The first word of the display name: "Hey Maya", not "Hey Maya Chen". */
const greetingName = (author: string) => author.trim().split(/\s+/u)[0] || author.trim();
/** A render as a person would say it: the name without its extension. */
const renderName = (fileName: string) => fileName.replace(/\.[^.]+$/, '');
const quoted = (text: string) => `\u201c${shortText(text)}\u201d`;

/**
 * The measured sentence for the draft, or null when neither loudness nor true peak could be compared.
 * Loudness first; true peak only when loudness was unavailable, so the draft says one plain fact.
 */
export function measuredClause(facts: Pick<FollowupFacts, 'loudnessDeltaLu' | 'truePeakDeltaDb' | 'versionNumber'>): string | null {
  const heard = `v${facts.versionNumber}`;
  const loud = facts.loudnessDeltaLu;
  if (loud !== null) {
    if (Math.abs(loud) < LOUDNESS_SAME_LU) return `measures about as loud as ${heard} (within ${LOUDNESS_SAME_LU} LU)`;
    return `measures ${one(Math.abs(loud))} LU ${loud > 0 ? 'louder' : 'quieter'} than ${heard}`;
  }
  const peak = facts.truePeakDeltaDb;
  if (peak !== null) {
    if (Math.abs(peak) < TRUE_PEAK_SAME_DB) return `peaks about the same as ${heard} (within ${TRUE_PEAK_SAME_DB} dB)`;
    return `peaks ${one(Math.abs(peak))} dB ${peak > 0 ? 'higher' : 'lower'} than ${heard}`;
  }
  return null;
}

/** The reply from a measured comparison. Pure, so the wording is tested. Null when nothing measurable compared. */
export function measuredDraft(facts: FollowupFacts): string | null {
  const clause = measuredClause(facts);
  if (!clause) return null;
  const span = `${noteClock(facts.window.startSeconds)} to ${noteClock(facts.window.endSeconds)}`;
  return `Hey ${greetingName(facts.author)}, thanks for the note at ${noteClock(facts.noteSeconds)} on v${facts.versionNumber}. `
    + `In ${renderName(facts.newerFileName)}, that section (${span}) ${clause}. `
    + `Can you give it a listen when I send it over? What do you think about ${quoted(facts.noteText)} now?`;
}

/** note_followup's caveat tags that make the measured number unreliable as a statement about the mix. */
const UNRELIABLE = new Set(['mono and stereo', 'lengths differ']);
/** The tags (followupHint.ts caveatTags) under which the draft states no number; empty when the number stands. */
export function unreliableCaveats(caveats: string[]): string[] {
  return caveatTags(caveats).filter(tag => UNRELIABLE.has(tag));
}

/** The reply when a newer render was measured but a caveat makes the number unreliable: no number, no question about the mix. */
export function newerRenderDraft(facts: Pick<FollowupFacts, 'author' | 'noteSeconds' | 'noteText' | 'versionNumber' | 'newerFileName'>): string {
  return `Thanks ${greetingName(facts.author)}, got your note at ${noteClock(facts.noteSeconds)} on v${facts.versionNumber} (${quoted(facts.noteText)}). `
    + `I have a newer render, ${renderName(facts.newerFileName)}, and I\u2019ll send it over.`;
}

/** The acknowledgement when nothing was compared: no measurement, no question about the music. */
export function acknowledgementDraft(note: { author: string; noteSeconds: number; noteText: string }): string {
  return `Thanks ${greetingName(note.author)}, got your note at ${noteClock(note.noteSeconds)} (${quoted(note.noteText)}). `
    + 'I haven\u2019t compared a newer render against it yet.';
}

const stop = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);

/** The receipt for a draft from a measured comparison. Pure, so the wording is tested. */
export function measuredReceipt(facts: FollowupFacts, draft: string, withheld: string[] = []): ReplyDraft {
  const span = `${noteClock(facts.window.startSeconds)} to ${noteClock(facts.window.endSeconds)}`;
  const loud = facts.loudnessDeltaLu === null ? 'loudness unavailable' : `loudness ${facts.loudnessDeltaLu > 0 ? '+' : ''}${one(facts.loudnessDeltaLu)} LU`;
  const peak = facts.truePeakDeltaDb === null ? 'true peak unavailable' : `true peak ${facts.truePeakDeltaDb > 0 ? '+' : ''}${one(facts.truePeakDeltaDb)} dB`;
  const check = facts.caveats.length ? ' Check the caveats in the evidence before you send it; the draft leaves them out.' : '';
  const summary = withheld.length
    ? `Draft reply to ${facts.author}: \u201c${draft}\u201d ${NOT_SENT} Wavi measured ${renderName(facts.newerFileName)} around the note, but the renders ${withheld.map(tag => (tag === 'lengths differ' ? 'differ in length' : 'are mono and stereo')).join(' and ')}, so the draft leaves the number out; it and the caveats are in the evidence.`
    : `Draft reply to ${facts.author}, from what Wavi measured around the note: \u201c${draft}\u201d ${NOT_SENT}${check}`;
  return {
    summary,
    draft,
    collaborator: facts.author,
    measuredFileName: facts.newerFileName,
    evidence: [
      `note | ${facts.author} | published v${facts.versionNumber} | ${noteClock(facts.noteSeconds)} ${quoted(facts.noteText)}`,
      `measured | ${facts.newerFileName} against ${facts.publishedFileName}, the file Studio published as v${facts.versionNumber} | ${span} | ${loud}, ${peak}`,
      ...facts.caveats.map(caveat => `caveat (not in the draft) | ${stop(caveat)}`),
      ...(withheld.length ? [`not in the draft | the measured difference (${withheld.join(', ')}), so it may be the render and not the mix`] : []),
      `not claimed | ${NOT_CLAIMED}`,
      `not sent | ${NO_ENDPOINT} ${NOT_SENT}`,
    ],
  };
}

/** The receipt for an acknowledgement when note_followup could not compare. */
export function acknowledgementReceipt(selected: SelectedNote, reason: string, draft: string): ReplyDraft {
  return {
    summary: `No measured comparison for ${selected.author}\u2019s note, so this is an acknowledgement only: \u201c${draft}\u201d ${NOT_SENT}`,
    draft,
    collaborator: selected.author,
    evidence: [
      `note | ${selected.author} | published v${selected.version.versionNumber} | ${noteClock(selected.note.timestampSeconds)} ${quoted(selected.note.text)}`,
      `no comparison | ${stop(reason)}`,
      `not claimed | The draft states no measurement and asks nothing about the mix.`,
      `not sent | ${NO_ENDPOINT} ${NOT_SENT}`,
    ],
  };
}

/** The whole answer. A refusal before a note is chosen (no notes, no such author, two matches) is returned as is. */
export async function draftNoteReply(deps: NoteFollowupDeps, input: { projectName: string; author?: string; remote: boolean }): Promise<ReplyDraft | Failure> {
  let selected: SelectedNote | null = null;
  // The phone gets no next command either way; the draft never carries one.
  const result = await noteFollowup({ ...deps, matchIntent: undefined }, { ...input, remote: true, onSelected: chosen => { selected = chosen; } });
  const chosen = selected as SelectedNote | null;
  if ('status' in result) {
    // A changed session, or a refusal before any note was chosen, has nothing to acknowledge.
    if (result.status === 'denied' || !chosen) return result;
    return acknowledgementReceipt(chosen, result.reason,
      acknowledgementDraft({ author: chosen.author, noteSeconds: chosen.note.timestampSeconds, noteText: chosen.note.text }));
  }
  const withheld = unreliableCaveats(result.facts.caveats);
  if (withheld.length) return measuredReceipt(result.facts, newerRenderDraft(result.facts), withheld);
  const draft = measuredDraft(result.facts);
  if (draft) return measuredReceipt(result.facts, draft);
  const fallback = chosen ?? null;
  if (!fallback) return { status: 'unavailable', reason: 'Wavi couldn\u2019t compare the renders around the note.' };
  return acknowledgementReceipt(fallback, 'Neither loudness nor true peak could be compared over the stretch around the note',
    acknowledgementDraft({ author: result.facts.author, noteSeconds: result.facts.noteSeconds, noteText: result.facts.noteText }));
}
