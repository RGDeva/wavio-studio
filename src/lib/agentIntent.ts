import type { StudioActionResult } from '../../electron/studioActions';
import type { WorkflowRun } from '../../electron/workflows/workflows';
import { typedRoomContribution } from '../../electron/studioActions';
import { parseSampleRole } from '../../electron/sampleScout/sampleScout';
import { resolveTarget } from '../../electron/mixCheck/targets';

export function playerHandoffReceipt(result: StudioActionResult, position?: unknown) {
  if (result.status !== 'opened_player') return null;
  const note = 'note' in result ? result.note : undefined;
  const version = 'version' in result ? result.version : undefined;
  const target = note ? `${note.author}’s note at ${note.timestampSeconds}s`
    : version ? `mix v${version.versionNumber}${typeof position === 'string' ? ` at ${position}` : ''}` : 'the Wavi player';
  return {
    stage: 'Sent to browser' as const,
    message: `Wavi requested ${target}. Press Play in the player. Playback isn’t verified.`,
    evidence: note ? [note.versionId, note.commentId] : version ? [version.versionId] : undefined,
  };
}

export type AgentIntent = {
  tool: string;
  project?: string;
  fields?: Record<string, string>;
  context?: 'versionPair' | 'note' | 'collaborator' | 'recipe';
  topic?: string;
};

// aliases: extra spoken answers such as "the stems". Letters and ordinals always work.
export type MeaningOption = { label: string; detail: string; command: string; receiptCaveat?: string; aliases?: string[] };
export type MeaningChoice = { chooseMeaning: { question: string; options: [MeaningOption, MeaningOption] } };

const reviewWords = new Set(['note', 'notes', 'comment', 'comments', 'feedback', 'message', 'messages', 'version', 'link']);

// Mirrors WaviAgentCommand.swift: "Find the harmony Maya sent" can mean Maya's review note
// Outside a bound Room, local stem files lack an authenticated sender.
function senderPhraseChoice(command: string): MeaningChoice | null {
  const m = /^(?:find|get|show(?: me)?) (?:the |that )?(\p{L}[\p{L}\p{N}-]*(?: \p{L}[\p{L}\p{N}-]*)??)(?: stems?| files?)? (?:that )?(\p{L}[\p{L}\p{M}.-]*) (?:sent|shared|uploaded|returned|sent back)(?: (?:me|us))?$/iu.exec(command);
  if (!m) return null;
  const role = m[1].toLowerCase();
  const sender = m[2];
  if (role.split(' ').some(word => reviewWords.has(word))) return null;
  return { chooseMeaning: {
    question: `Did you mean ${sender}’s note about the ${role}, or ${role} stem files?`,
    options: [
      { label: `${sender}’s note about the ${role}`, detail: 'Author is verified', command: `Take me to ${sender}’s note about the ${role}`,
        aliases: ['note', 'comment', 'review note'] },
      { label: `${role.charAt(0).toUpperCase()}${role.slice(1)} stem files`, detail: 'Wavi doesn’t track who sent a file',
        command: `Find the ${role} stem`, receiptCaveat: `Wavi doesn’t record who sent a file, so this isn’t confirmed as ${sender}’s.`,
        aliases: ['stem', 'stems', 'stem file', 'stem files', 'file', 'files'] },
    ],
  } };
}

// How a meaning answer is compared with a command: lowercase, curly apostrophes straight, no closing punctuation and
// single spaces. Labels and aliases are compared without double quotes too (meaningAnswerText), so "The project
// “Spotify”" said back matches its label, while the original sentence typed again ("Check the mix for Spotify") does
// not match option A's quoted command. Mirrored in WaviAgentCommand.resolveMeaningAnswer.
const plainAnswerText = (value: string) => value.toLowerCase().replace(/’/g, "'").replace(/[.!?]+$/, '').replace(/\s+/g, ' ').trim();
export const meaningAnswerText = (value: string) => plainAnswerText(value.replace(/["“”]/g, ''));

// Resolves a typed or spoken answer to a pending sender-phrase choice. Mirrors
// WaviAgentCommand.resolveMeaningAnswer in Swift so "B", "the stems" and a click pick the same option.
export function resolveMeaningAnswer(raw: string, options: MeaningOption[]): MeaningOption | null {
  const said = plainAnswerText(raw);
  const answer = said.replace(/^(?:option|choice|choose|pick) /, '').replace(/^the /, '').replace(/ one$/, '');
  // The answer as said too, so a label that starts with "the" ("The project “Spotify”") matches when read back.
  const labelAnswers = [meaningAnswerText(answer), meaningAnswerText(said)];
  const exact = options.find(option => [answer, said].includes(plainAnswerText(option.command)) || labelAnswers.includes(meaningAnswerText(option.label)));
  if (exact) return exact;
  const byIndex = [['a', 'first', '1', 'one'], ['b', 'second', '2', 'two'], ['c', 'third', '3', 'three'],
    ['d', 'fourth', '4', 'four'], ['e', 'fifth', '5', 'five']];
  const index = byIndex.findIndex(answers => answers.includes(answer));
  if (index >= 0 && options[index]) return options[index];
  return options.find(option => option.aliases?.includes(meaningAnswerText(answer))) ?? null;
}

/** Project DAW names a producer says, mapped to Studio adapter ids. */
const DAW_NAMES: Array<[RegExp, string]> = [
  [/^ableton(?: live)?$/i, 'ableton'],
  [/^(?:fl|fl studio|fruity ?loops)$/i, 'fl-studio'],
  [/^reaper$/i, 'reaper'],
  [/^logic(?: pro)?$/i, 'logic'],
  [/^pro ?tools$/i, 'pro-tools'],
];

export function dawIdFromName(name: string): string | undefined {
  return DAW_NAMES.find(([pattern]) => pattern.test(name.trim()))?.[1];
}

const PRONOUNS = /^(?:she|he|they|her|him|them)$/i;

/**
 * "What changed since yesterday?" needs a timestamp. Local calendar days, because that is
 * what a producer means by yesterday. Returns null for a period Wavi doesn't interpret.
 */
export function sinceCutoff(period: string, now: Date): string | null {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const normalized = period.toLowerCase();
  if (normalized === 'today' || normalized === 'this morning') return start.toISOString();
  if (normalized === 'yesterday') { start.setDate(start.getDate() - 1); return start.toISOString(); }
  if (normalized === 'last week') { start.setDate(start.getDate() - 7); return start.toISOString(); }
  return null;
}

/**
 * Resolves "she", "her" or "they" to the collaborator the conversation last verified in the
 * same project. Anything else asks: a guessed person would put words in someone's mouth.
 */
export function resolveCollaboratorReference(
  lastCollaborator: { projectId: string; name: string } | null,
  projectId: string,
): { author: string } | { failure: string } {
  if (!lastCollaborator) return { failure: 'Who do you mean? Name the collaborator, for example “What did Maya change?”.' };
  if (lastCollaborator.projectId !== projectId) {
    return { failure: `${lastCollaborator.name} was in a different project. Name the collaborator for this one.` };
  }
  return { author: lastCollaborator.name };
}

/** Spoken lead-ins and tails that carry no meaning ("um, okay, find…", "…thanks"). Mirrors Wavi Agent's removingSpokenFillers. */
export function removeSpokenFillers(command: string): string {
  return command
    .replace(/^(?:(?:uh+|um+|erm|hmm|so|okay|ok|alright|hey wavi|hey|wavi),?\s+)+/i, '')
    .replace(/(?:,?\s+(?:uh+|um+|please|thanks|thank you))+$/i, '');
}

/** "Create a link, actually never mind": the producer changed course, so neither half is safe to run. Mirrors Wavi Agent's containsSelfCorrection. */
export function containsSelfCorrection(command: string): boolean {
  return /(?:^|[\s,;])(?:no wait|wait no|actually no|actually,? (?:don['’]?t|never ?mind|cancel)|never ?mind|scratch that|cancel that|forget (?:it|that)|don['’]?t do (?:it|that))(?:$|[\s,.;!?])/i.test(command);
}

const SAMPLE_FIT = String.raw`(?:fits?|works?|would (?:fit|work)|goes with|go with|matches|match)(?: (?:here|with (?:this|the) (?:session|project|beat|track|song)|in (?:this|the) (?:session|project|beat|track|song)|this (?:session|project|beat|track|song)))?`;
const SAMPLE_NOUN = /^(?:samples?|sounds?)$/i;

/** Role words before "samples", or null when a word is not a sample role ("plugins that fit" is not a sample search). */
function sampleRoleField(phrase: string | undefined): { role?: string } | null {
  const words = (phrase ?? '').trim();
  if (!words || SAMPLE_NOUN.test(words)) return {};
  const role = parseSampleRole(words);
  return role ? { role } : null;
}

/**
 * "Find samples that fit this session", "find me a kick that fits", "any vocal chops in key?",
 * "what samples would work here". Read-only: Sample Scout ranks the producer's own library.
 */
export function matchSampleIntent(command: string): AgentIntent | null {
  let m: RegExpExecArray | null;
  const intent = (field: { role?: string } | null): AgentIntent | null => field ? { tool: 'find_samples', ...(field.role ? { fields: { role: field.role } } : {}) } : null;
  if ((m = new RegExp(String.raw`^(?:find|show(?: me)?|get|pull up|suggest|recommend|give me)(?: me)? (?:some |a |an |any |the )?(.+?) (?:that|which) ${SAMPLE_FIT}$`, 'i').exec(command))) {
    return intent(sampleRoleField(m[1]));
  }
  if ((m = /^(?:find|suggest|show(?: me)?|get)(?: me)? (?:some )?(?:(.+?) )?samples? (?:for|in) (?:this|the|my) (?:session|project|beat|track|song)$/i.exec(command))) {
    return intent(sampleRoleField(m[1]));
  }
  if ((m = /^(?:any|got any|do i have any|do i have an?|are there any|is there an?) (.+?) (?:in key|in tempo|on tempo|in time|that (?:fits?|works?|would (?:fit|work))|for (?:this|the) (?:session|project|beat|track|song)|here)(?: (?:and|or) (?:in key|in tempo|on tempo))?$/i.exec(command))) {
    return intent(sampleRoleField(m[1].replace(/ (?:in my library|from my library)$/i, '')));
  }
  if ((m = /^what ((?:.+? )?(?:samples?|sounds?|loops?)) (?:(?:would|will|could|might) (?:work|fit|go)|should i (?:use|try|add))(?: (?:here|in (?:this|the) (?:session|project|beat|track|song)|with (?:this|the) (?:session|project|beat|track|song)|with this))?$/i.exec(command))) {
    return intent(sampleRoleField(m[1]));
  }
  if (/^(?:sample suggestions|suggest (?:some )?samples|scout (?:my )?samples)$/i.test(command)) return { tool: 'find_samples' };
  return null;
}

const MIX_NOUN = String.raw`(?:mix|master|mixdown|bounce|render|track|song|record|tune|beat)`;
const RENDER_NOUN = String.raw`(?:mix|master|mixdown|bounce|render)`;
const OWNER = String.raw`(?:this |the |my |our |that )?`;

/**
 * Mix Check: "Check the latest mix", "Is this mix ready for Spotify?", "How loud is the master?",
 * "Compare my mix to Midnight City". Read-only measurements of the producer's own render.
 */
export function matchMixCheckIntent(command: string): AgentIntent | { clarify: string } | null {
  let m: RegExpExecArray | null;
  const withTarget = (name: string): AgentIntent | { clarify: string } => {
    const target = resolveTarget(name.replace(/^(?:the |a |an )/i, '').replace(/ (?:upload|release|delivery|streaming)$/i, ''));
    return target ? { tool: 'check_mix', fields: { target: target.id } }
      : { clarify: 'Wavi has loudness references for Spotify, Apple Music, YouTube, Tidal, Amazon Music, EBU R128 broadcast and loud club or CD masters. Which one?' };
  };
  if ((m = new RegExp(String.raw`^compare ${OWNER}(?:latest |newest |current )?${RENDER_NOUN} (?:to|with|against) (.+)$`, 'i').exec(command))
      || (m = new RegExp(String.raw`^(?:reference|a/b|ab) ${OWNER}${RENDER_NOUN} (?:to|with|against) (.+)$`, 'i').exec(command))
      || (m = new RegExp(String.raw`^how does ${OWNER}${RENDER_NOUN} compare (?:to|with|against) (.+)$`, 'i').exec(command))) {
    const reference = m[1].trim().replace(/^["“'‘](.+)["”'’]$/, '$1');
    if (/^(?:the |a |my |our |that )?(?:reference|ref|reference track|reference song|references|other (?:track|song|mix)|a reference)$/i.test(reference)) {
      return { clarify: 'Which reference? Name a track Studio has indexed, for example “Compare my mix to Midnight City”.' };
    }
    return { tool: 'compare_mix_to_reference', fields: { reference } };
  }
  if ((m = new RegExp(String.raw`^(?:is|are) (?:this|it|that|the|my|our)(?: ${MIX_NOUN})? (?:ready|good to go|loud enough|okay|ok) for (.+)$`, 'i').exec(command))
      || (m = new RegExp(String.raw`^check ${OWNER}(?:latest |newest )?${MIX_NOUN} (?:for|against) (spotify|apple music|apple|youtube|youtube music|tidal|amazon music|amazon|ebu r128|r128|broadcast|club|cd)$`, 'i').exec(command))
      || (m = new RegExp(String.raw`^how (?:will|would) ${OWNER}${MIX_NOUN} (?:play|land|do) on (.+)$`, 'i').exec(command))) {
    const name = m[1].trim();
    // "Is this ready for release" is the release workflow, matched earlier; anything else here names a destination.
    if (/^(?:release|mastering|mixing|review|feedback)$/i.test(name)) return null;
    return withTarget(name);
  }
  if (new RegExp(String.raw`^(?:check|measure|analy[sz]e|meter) ${OWNER}(?:latest |newest |most recent |last |final )?${RENDER_NOUN}(?: (?:loudness|levels?|lufs))?$`, 'i').test(command)
      || new RegExp(String.raw`^(?:is|are) ${OWNER}${MIX_NOUN} (?:too loud|too quiet|loud enough|too hot|too squashed|over-?compressed)$`, 'i').test(command)
      || new RegExp(String.raw`^how loud is ${OWNER}(?:latest |newest |final )?${MIX_NOUN}$`, 'i').test(command)
      || new RegExp(String.raw`^what(?:['’]s| is) the (?:loudness|lufs|true peak|peak level) (?:of|on|for) ${OWNER}(?:latest |newest )?${MIX_NOUN}$`, 'i').test(command)
      || new RegExp(String.raw`^what (?:lufs|loudness) is ${OWNER}${MIX_NOUN}$`, 'i').test(command)
      || new RegExp(String.raw`^(?:check|scan) ${OWNER}(?:latest )?${MIX_NOUN} for (?:clipping|clips|distortion|overs|peaks|dc offset|phase(?: issues)?|mono compatibility)$`, 'i').test(command)
      || new RegExp(String.raw`^(?:is|does) ${OWNER}${MIX_NOUN} (?:clipping|clip|have (?:any )?clipping)$`, 'i').test(command)
      || /^check for clipping$/i.test(command)
      || /^mix check$/i.test(command)) {
    return { tool: 'check_mix' };
  }
  return null;
}

// ── Delivery Check ──
// The words deliver, distribution, distributor, label and mastering mean a delivery spec, so
// they route to check_delivery. A platform name ("Is this mix ready for Spotify?") names a
// loudness reference and stays check_mix; "ready for release" stays the release workflow.

/** The delivery preset a destination phrase names, or null when it names none. */
function deliveryPreset(phrase: string): 'distribution' | 'label' | 'mastering_handoff' | null {
  if (/\b(?:mastering|premaster|pre-master)\b/i.test(phrase)) return 'mastering_handoff';
  if (/\b(?:record )?labels?\b/i.test(phrase)) return 'label';
  if (/\b(?:deliver(?:y|ed|ing|able)?|distribution|distributors?|distro|dsps?)\b/i.test(phrase)) return 'distribution';
  return null;
}

/**
 * Delivery Check: "Is this master ready to deliver?", "Check the master for distribution",
 * "Is this ready for the label?", "Check this file for mastering", "Is the bounce ready to
 * send to mastering?". Read-only checks of the producer's own render against a delivery preset.
 */
export function matchDeliveryIntent(command: string): AgentIntent | null {
  const intent = (preset: ReturnType<typeof deliveryPreset>): AgentIntent | null => (preset ? { tool: 'check_delivery', fields: { preset } } : null);
  const subject = String.raw`(?:this|it|that|the|my|our)(?: (?:latest |newest |final )?(?:${MIX_NOUN}|file|wav|export|premaster))?`;
  let m: RegExpExecArray | null;
  // "Check “Glass Harbor Master.wav” for distribution": what the proactive master hint fills in.
  // The quoted WAV or AIFF file name keeps it apart from a project or a platform, and the preset
  // must be a delivery word; check_delivery still only matches the name among indexed renders.
  if ((m = /^check ["“]([^"“”]+\.(?:wav|wave|aiff?|aifc))["”] for (.+)$/iu.exec(command))) {
    const preset = deliveryPreset(m[2].trim());
    return preset ? { tool: 'check_delivery', fields: { file: m[1].trim(), preset } } : null;
  }
  if ((m = new RegExp(String.raw`^(?:is|are) ${subject} (?:ready|good to go|okay|ok|good|fit) (?:to|for) (.+)$`, 'i').exec(command))
      || (m = new RegExp(String.raw`^(?:can|could|should) (?:i|we) (?:send|deliver|submit|upload|give) ${subject} (?:to|for) (.+)$`, 'i').exec(command))
      || (m = new RegExp(String.raw`^(?:check|verify|validate|test|inspect) ${OWNER}(?:latest |newest |final )?(?:${MIX_NOUN}|file|wav|export|premaster)(?: file)? (?:for|before|against) (.+)$`, 'i').exec(command))
      || (m = new RegExp(String.raw`^(?:check|verify|validate|test) (?:this|it|that) (?:for|before|against) (.+)$`, 'i').exec(command))) {
    const phrase = m[1].trim();
    // Anything naming a platform or a problem (clipping, Spotify) is not a delivery spec.
    return intent(deliveryPreset(phrase) ?? (/^(?:deliver|delivery|send(?:ing)? (?:it )?off)$/i.test(phrase) ? 'distribution' : null));
  }
  if ((m = new RegExp(String.raw`^(?:is|are) ${subject} (?:deliverable|ready to deliver|ready for delivery)$`, 'i').exec(command))) return intent('distribution');
  if (/^(?:run |do )?(?:a |the )?delivery (?:check|spec(?: check)?|qc)$/i.test(command)
      || /^check (?:the )?delivery(?: specs?)?$/i.test(command)) {
    return intent('distribution');
  }
  return null;
}

// ── Stem Pack Check ──
// "stems" together with check, ready, line up or send means the stem set is about to go to a
// mix engineer, so it routes to check_stems. A role ("Find the bass stem", "Show me all the
// vocal stems") keeps find_stem and list_stems, and a link with stems keeps create_private_link.
const STEM_SET = String.raw`(?:(?:the|my|our|these|those|this project['’]s|all(?: the| my| our)?) )?(?:(?:exported|final|bounced|new|latest) )?stems?(?: (?:pack|folder|export|files))?`;
const STEM_DESTINATION = String.raw`(?: (?:for|to|before (?:sending (?:them )?to|i send (?:them )?to)) (?:the |a |my |our )?(?:mix(?:ing)? engineer|mixer|engineer|mix|mixing|handoff|hand-off|.+))?`;

/**
 * Stem Pack Check: "Are my stems ready to send?", "Check the stems", "Check the stems for the
 * mix engineer", "Do the stems line up?". Read-only measurements of the project's stem set.
 */
export function matchStemCheckIntent(command: string): AgentIntent | null {
  const intent: AgentIntent = { tool: 'check_stems' };
  // A quoted folder ("Check the stems in “Stems 2”") is what the proactive stem hint fills in.
  // The quotes keep a folder apart from a project name; Stem Check matches it among indexed folders only.
  const named = /^(?:check|verify|inspect|review) (?:the |my )?stems in (?:the )?(?:folder )?["“'‘]([^"“”'‘’]+)["”'’](?: folder)?$/i.exec(command);
  if (named) return { ...intent, fields: { folder: named[1].trim() } };
  if (new RegExp(String.raw`^(?:is|are) ${STEM_SET} (?:ready|good to go|good|ok|okay|all set|fine)(?: to (?:send|go|share|deliver|hand off|export))?${STEM_DESTINATION}$`, 'i').test(command)
      || new RegExp(String.raw`^(?:check|verify|validate|inspect|test|qc|audit|review) ${STEM_SET}${STEM_DESTINATION}$`, 'i').test(command)
      || new RegExp(String.raw`^(?:do|does|will) ${STEM_SET} (?:all )?(?:line up|lineup|align|match up|match|sync up)(?: properly| correctly)?${STEM_DESTINATION}$`, 'i').test(command)
      || new RegExp(String.raw`^(?:can|could|should) (?:i|we) send ${STEM_SET}${STEM_DESTINATION}$`, 'i').test(command)
      || /^(?:run |do )?(?:a |the )?stems? (?:pack )?check$/i.test(command)) {
    return intent;
  }
  return null;
}

// ── Mix Version Compare ──
// The rule that keeps versions apart from references: a comparison is between versions of
// the same mix only when its target is a version marker ("v2", "Mix v2", "version 2"), an
// earlier one ("the last version", "the previous bounce", "the old one") or the new bounce
// itself. Any other name ("Compare my mix to Midnight City") stays compare_mix_to_reference.
// A bare "What changed since v2?" keeps its existing diff_versions route (project versions);
// mix versions need a render word: "What changed in the mix since v2?", "since mix v2",
// "since the last bounce". Questions about loudness or compression between versions
// ("Is v3 more compressed than v2?") are always mix versions, since project files have neither.
const VERSION_MARK = String.raw`(?:v ?\d{1,3}(?:\.\d{1,2})?|version \d{1,3})`;
/** "Mix v3", "the master v2", "v3", "Night Drive Mix v3", "version 2 of the mix". Group 1 is the name to pass on. */
const NAMED_VERSION = String.raw`(?:the |my |our |this )?((?:[\p{L}\p{N}'’]+ ){0,3}?(?:${RENDER_NOUN} )?${VERSION_MARK})(?: of (?:the |this |my |our )?${RENDER_NOUN})?`;
const EARLIER_VERSION = String.raw`(?:the |my |our )?(?:last|previous|prior|older|old|earlier|original|first) (?:version|one|${RENDER_NOUN})(?: of (?:it|this|the ${RENDER_NOUN}|this ${RENDER_NOUN}|my ${RENDER_NOUN}))?`;
const NEW_VERSION = String.raw`(?:the |my |our |this )?(?:new|newest|latest|current|last) (?:${RENDER_NOUN}|version(?: of (?:the |this |my )?${RENDER_NOUN})?)`;
const VERSION_ADJ = String.raw`(?:louder|quieter|softer|hotter|more compressed|less compressed|more limited|less limited|more squashed|less squashed|more dynamic|less dynamic|brighter|darker|wider|narrower|longer|shorter|bassier)`;
const CHANGED = String.raw`what(?:['’]s| has| have| is)? (?:changed|different)`;

const versionNumber = (name: string) => {
  const m = /(\d{1,3}(?:\.\d{1,2})?)$/.exec(name);
  return m ? Number(m[1]) : null;
};

/** Two named versions in either order ("v3 and v2", "between v2 and v3"): the lower number is the older one. */
function versionPair(first: string, second: string, ordered: boolean): AgentIntent {
  const a = versionNumber(first), b = versionNumber(second);
  const [to, from] = ordered || a === null || b === null || a >= b ? [first, second] : [second, first];
  return { tool: 'compare_mix_versions', fields: { from, to } };
}

/**
 * Mix Version Compare: "Compare this mix to the last version", "Compare Mix v3 to Mix v2",
 * "What changed in the mix since v2?", "Did the new bounce get louder?", "Is v3 more
 * compressed than v2?". Read-only measurements of two of the producer's own renders.
 */
export function matchMixVersionsIntent(command: string): AgentIntent | null {
  const intent = (fields: Record<string, string> = {}): AgentIntent =>
    Object.keys(fields).length ? { tool: 'compare_mix_versions', fields } : { tool: 'compare_mix_versions' };
  const r = (source: string) => new RegExp(source, 'iu');
  const hasRenderWord = r(String.raw`\b${RENDER_NOUN}\b`).test(command);
  let m: RegExpExecArray | null;
  // "Compare “Glass Harbor Mix v3.wav” with “Glass Harbor Mix v2.wav”": what the proactive bounce
  // hint fills in. Both sides quoted WAV or AIFF file names, newer first, so it can never be read as
  // a reference; compare_mix_versions still only matches them among indexed renders.
  if ((m = /^compare ["“]([^"“”]+\.(?:wav|wave|aiff?|aifc))["”] (?:to|with|against) ["“]([^"“”]+\.(?:wav|wave|aiff?|aifc))["”]$/iu.exec(command))) {
    return intent({ from: m[2].trim(), to: m[1].trim() });
  }
  // "Compare the last two mixes": the newest render against the one before it. "Compare the last two
  // versions" names no render word, so it keeps its diff_versions route (project versions).
  if (r(String.raw`^compare (?:the |my |our )?(?:last|latest|newest|most recent) two (?:mixes|masters|mixdowns|bounces|renders|mix versions|versions of (?:the |my |our )?(?:mix|master))$`).test(command)) {
    return intent();
  }
  // "Compare this mix to the last version", "compare the new bounce with the old one".
  if (r(String.raw`^compare ${OWNER}(?:new |newest |latest |current )?${RENDER_NOUN} (?:to|with|against) ${EARLIER_VERSION}$`).test(command)
      || r(String.raw`^compare ${NEW_VERSION} (?:to|with|against) ${EARLIER_VERSION}$`).test(command)) {
    return intent();
  }
  // "Compare my mix to v2", "compare the new bounce with mix v2".
  if ((m = r(String.raw`^compare (?:${OWNER}(?:new |newest |latest |current )?${RENDER_NOUN}|${NEW_VERSION}) (?:to|with|against) ${NAMED_VERSION}$`).exec(command))) {
    return intent({ from: m[1] });
  }
  // "Compare Mix v3 to the previous version".
  if ((m = r(String.raw`^compare ${NAMED_VERSION} (?:to|with|against) ${EARLIER_VERSION}$`).exec(command)) && hasRenderWord) {
    return intent({ to: m[1] });
  }
  // "Compare Mix v3 to Mix v2", "compare v3 of the mix with v2", "compare mix v2 and mix v3".
  if ((m = r(String.raw`^compare ${NAMED_VERSION} (to|with|against|and|vs\.?|versus) ${NAMED_VERSION}$`).exec(command)) && hasRenderWord) {
    return versionPair(m[1], m[3], /^(?:to|with|against)$/i.test(m[2]));
  }
  // "What changed in the mix since v2?", "what's different in the master since the last version?"
  if ((m = r(String.raw`^${CHANGED} (?:in|on|with) (?:the |this |my |our )?(?:new |latest |newest )?${RENDER_NOUN} since (?:${NAMED_VERSION}|${EARLIER_VERSION})$`).exec(command))) {
    return intent(m[1] ? { from: m[1] } : {});
  }
  // "What changed since mix v2?", "what changed since v2 of the mix?", "since the last bounce?"
  if ((m = r(String.raw`^${CHANGED} since (?:the |my )?(${RENDER_NOUN} ${VERSION_MARK})$`).exec(command))
      || (m = r(String.raw`^${CHANGED} since (?:the )?(${VERSION_MARK}) of (?:the |this |my |our )?${RENDER_NOUN}$`).exec(command))) {
    return intent({ from: m[1] });
  }
  if (r(String.raw`^${CHANGED} since (?:the |my |our )?(?:last|previous|prior) ${RENDER_NOUN}$`).test(command)
      || r(String.raw`^${CHANGED} (?:in|on|with|about) ${NEW_VERSION}$`).test(command)
      || r(String.raw`^${CHANGED} (?:in|on) (?:the |this |my |our )${RENDER_NOUN}$`).test(command)
      || r(String.raw`^what(?:['’]s| is) new (?:in|about) ${NEW_VERSION}$`).test(command)) {
    return intent();
  }
  // "What changed between mix v2 and mix v3?", "what's the difference between v2 and v3 of the mix?"
  if (((m = r(String.raw`^what (?:changed|is different) between ${NAMED_VERSION} and ${NAMED_VERSION}$`).exec(command))
      || (m = r(String.raw`^(?:what(?:['’]s| is) )?the difference between ${NAMED_VERSION} and ${NAMED_VERSION}$`).exec(command)))
      && hasRenderWord) {
    return versionPair(m[1], m[2], false);
  }
  // "Did the new bounce get louder?", "is the new mix more compressed than the old one?", "did the master get louder?"
  if (r(String.raw`^(?:did|has) ${NEW_VERSION} (?:get|gotten|become|come out) ${VERSION_ADJ}(?: than ${EARLIER_VERSION})?$`).test(command)
      || r(String.raw`^(?:is|was) ${NEW_VERSION} ${VERSION_ADJ}(?: than ${EARLIER_VERSION})?$`).test(command)
      || r(String.raw`^(?:did|has) (?:the |my |our |this )?${RENDER_NOUN} (?:get|gotten|become) ${VERSION_ADJ}$`).test(command)) {
    return intent();
  }
  // "Is v3 more compressed than v2?", "did mix v3 get louder than v2?"
  if ((m = r(String.raw`^(?:is|was|did|has) ${NAMED_VERSION} (?:get |gotten |become )?${VERSION_ADJ} than ${NAMED_VERSION}$`).exec(command))) {
    return intent({ from: m[2], to: m[1] });
  }
  if ((m = r(String.raw`^(?:is|was|did|has) ${NAMED_VERSION} (?:get |gotten |become )?${VERSION_ADJ}(?: than ${EARLIER_VERSION})?$`).exec(command))) {
    return intent({ to: m[1] });
  }
  return null;
}

/** Spoken time windows for takes, as the `since` argument: a local-day cutoff or "last session". */
function takeWindow(phrase: string | undefined, now: Date): string | null | undefined {
  if (!phrase) return undefined;
  const p = phrase.toLowerCase();
  if (/^(?:last|this|latest) session$/.test(p)) return 'last session';
  if (p === 'tonight' || p === 'this evening') return sinceCutoff('today', now);
  if (p === 'last night') return sinceCutoff('yesterday', now);
  return sinceCutoff(p, now);
}

const TAKE_TIME = String.raw`(?:,? (?:from|since|recorded|in|during|of) (?:the |my |our )?|,? )(today|tonight|this morning|this evening|yesterday|last night|last week|(?:last|this|latest) session)`;
const TAKE_DAY = String.raw`(?:(today|tonight|yesterday)['’]s |(?:the |my |our )?(?:(last|latest) session['’]s) )`;
const TAKE_DET = String.raw`(?:(?:all |any |some )?(?:of )?(?:the |my |our |these |those )?)`;
/** Up to three words naming a source, like "vocal", "lead vox" or "guitar". */
const TAKE_SOURCE = String.raw`((?:[\p{L}\p{N}]+ ){0,3}?)`;
const TAKE_PROBLEM = String.raw`(?:clipped|clip|clipping|are clipping|were clipping|have clipping|have clips|are too quiet|were too quiet|are quiet|are too low|are noisy|were noisy|have (?:a |any )?noise(?: problems?| issues?)?|have hiss|are too short|are false starts|are clean|have (?:problems|issues)|need (?:a )?(?:look|attention|redoing))`;
const TAKE_FILLER_WORDS = new Set(['recorded', 'new', 'latest', 'recent', 'raw', 'all', 'last', 'newest']);

/**
 * Take Review: "Which vocal takes clipped?", "Which takes are too quiet?", "Review the vocal takes",
 * "Check the takes from today", "Any takes with a noise problem?". Read-only measurements of the
 * producer's own takes; never a judgement of the performance.
 */
export function matchTakeReviewIntent(command: string, now: Date = new Date()): AgentIntent | null {
  if (!/\btakes?\b|\bcomps\b/i.test(command)) return null;
  if (/^take review$/i.test(command)) return { tool: 'review_takes' };
  let rest = command;
  let since: string | undefined;
  // A window can sit at the end ("…takes from today") or before the question ("Which takes from today clipped?").
  const time = new RegExp(`${TAKE_TIME}$`, 'iu').exec(rest)
    ?? new RegExp(String.raw`,? (?:from|since|recorded) (?:the |my |our )?(today|tonight|this morning|this evening|yesterday|last night|last week|(?:last|this|latest) session)(?= )`, 'iu').exec(rest);
  if (time) {
    const window = takeWindow(time[1], now);
    if (window === null) return null;
    since = window;
    rest = rest.slice(0, time.index) + rest.slice(time.index + time[0].length);
  }
  const NOUN = String.raw`(?:takes?|comps)`;
  const patterns = [
    new RegExp(String.raw`^(?:review|check|analy[sz]e|measure|scan|meter|look (?:at|over)|go (?:through|over)|run through) ${TAKE_DET}${TAKE_DAY}?${TAKE_SOURCE}${NOUN}(?: (?:for|from) (?:clipping|clips|noise|hiss|levels?|problems|issues|false starts))?$`, 'iu'),
    new RegExp(String.raw`^(?:which|what) (?:of )?(?:the |my |our |these |those )?${TAKE_DAY}?${TAKE_SOURCE}${NOUN} ${TAKE_PROBLEM}$`, 'iu'),
    new RegExp(String.raw`^(?:did|do|does) any (?:of )?(?:the |my |our |these |those )?${TAKE_DAY}?${TAKE_SOURCE}${NOUN} (?:clip|have (?:any )?clipping|have (?:a |any )?noise(?: problems?| issues?)?|have hiss|sound noisy|come out too quiet|have (?:problems|issues))$`, 'iu'),
    new RegExp(String.raw`^(?:is|are) (?:any (?:of )?)?(?:the |my |our |these |those )?${TAKE_DAY}?${TAKE_SOURCE}${NOUN} (?:clipping|clipped|too quiet|too low|noisy|too noisy|too short)$`, 'iu'),
    new RegExp(String.raw`^(?:any|are there any|got any) ${TAKE_DAY}?${TAKE_SOURCE}${NOUN} (?:with|that have|that has) (?:a |any )?(?:noise|hiss|clipping|clips|level|levels?)(?: problems?| issues?)?$`, 'iu'),
    new RegExp(String.raw`^(?:any|are there any|got any) (?:noisy|clipped|clipping|quiet|short) ${TAKE_DAY}?${TAKE_SOURCE}${NOUN}$`, 'iu'),
    new RegExp(String.raw`^how (?:are|do) (?:the |my |our )?${TAKE_DAY}?${TAKE_SOURCE}${NOUN} (?:look|measure|measuring|looking)$`, 'iu'),
  ];
  for (const pattern of patterns) {
    const m = pattern.exec(rest);
    if (!m) continue;
    const day = m[1] ?? (m[2] ? 'last session' : undefined);
    if (day && !since) {
      const window = takeWindow(day, now);
      if (window === null) return null;
      since = window;
    }
    const source = (m[3] ?? '').trim().split(' ').filter(word => word && !TAKE_FILLER_WORDS.has(word.toLowerCase())).join(' ');
    // "Check the mix takes" or "the stem takes" are not take sources.
    if (/^(?:mix|master|stem|stems|bounce|reference)$/i.test(source)) return null;
    const fields: Record<string, string> = {};
    if (source) fields.source = source.toLowerCase();
    if (since) fields.since = since;
    return Object.keys(fields).length ? { tool: 'review_takes', fields } : { tool: 'review_takes' };
  }
  return null;
}

// ── Mix hand-off workflow ──
// An imperative "get ... ready" or "prep" with a mix hand-off destination asks for the whole
// hand-off: stems, mix, versions, then one approval to save a note. A question ("Are my stems
// ready to send?") only asks to check, so it stays check_stems.
const MIXER = String.raw`(mix(?:ing)? engineer|mixer)`;
const MIXER_TARGET = String.raw`(?:for|to|to send to|to go to|to hand off to) (?:my|the|our|a) ${MIXER}`;
const HANDOFF_SUBJECT = String.raw`(?:this|it|that|everything|(?:the|this|my|our) (?:project|session|song|track|mix|beat))`;

/**
 * "Get this ready for my mix engineer", "Prep the mix hand-off", "Get the stems ready to send".
 * Names the reader only when the phrase names one.
 */
export function matchMixHandoffIntent(command: string): AgentIntent | null {
  let m: RegExpExecArray | null;
  if ((m = new RegExp(String.raw`^(?:get|make) ${HANDOFF_SUBJECT} ready ${MIXER_TARGET}$`, 'i').exec(command))
      || (m = new RegExp(String.raw`^(?:prep|prepare|set up) ${HANDOFF_SUBJECT} ${MIXER_TARGET}$`, 'i').exec(command))
      || (m = new RegExp(String.raw`^(?:prep|prepare|set up|put together|start|get ready) (?:a |the |my |our )?(?:collaborator )?(?:hand-?off|handover) ${MIXER_TARGET}$`, 'i').exec(command))
      || (m = new RegExp(String.raw`^hand ${HANDOFF_SUBJECT} off ${MIXER_TARGET}$`, 'i').exec(command))
      || (m = new RegExp(String.raw`^(?:prep|prepare|set up|put together|start|get ready|do) (?:a |the |my |our )?mix(?:ing)? (?:hand-?off|handover)(?: ${MIXER_TARGET})?$`, 'i').exec(command))
      || (m = new RegExp(String.raw`^get ${STEM_SET} ready(?: to (?:send|go|hand off)(?: off)?)?(?: ${MIXER_TARGET})?$`, 'i').exec(command))) {
    const reader = m[1]?.toLowerCase();
    return { tool: 'run_workflow', fields: reader ? { workflow: 'mix_handoff', reader } : { workflow: 'mix_handoff' } };
  }
  return null;
}

/** Who a hand-off note is for. "for my mix engineer" names a reader, never a project. */
const REPORT_READER = /^(?:my|our|the|a|an) /i;
const REPORT_DAY = String.raw`(?:the |this |my |our |today['’]s |tonight['’]s |yesterday['’]s )`;
const REPORT_DOC = String.raw`(?:session (?:notes|report|recap|write-?up)|(?:hand-?off|handover) (?:notes?|report)|(?:notes|a report|report|a recap|recap) (?:on|from|for|of) ${REPORT_DAY}?session)`;
const REPORT_WHEN = String.raw`(today|tonight|this morning|this evening|yesterday|last night|(?:the )?(?:last|latest) session)`;

/**
 * Session Report: "Write up session notes for Glass Harbor", "Make a session report",
 * "Summarize today's session for my mix engineer". Previews a Markdown hand-off note; the file
 * is written only after Approve.
 *
 * The rule: a request is a report when it asks for notes, a report, a recap, a write-up or a
 * hand-off note, names a session by time (today's, yesterday's, the last session), or names who
 * it is for (for my mix engineer). A bare "Summarize this session" or "Summarize this project"
 * stays project_summary: a spoken answer with nothing to write.
 */
export function matchSessionReportIntent(command: string, now: Date = new Date()): AgentIntent | null {
  let rest = command.trim();
  let since: string | undefined;
  let reader: string | undefined;
  let m: RegExpExecArray | null;
  // A trailing window: "…from yesterday", "…for today", "…of the last session".
  if ((m = new RegExp(String.raw`,? (?:from|for|of|since) ${REPORT_WHEN}$`, 'i').exec(rest))) {
    const window = takeWindow(m[1].replace(/^the /i, ''), now);
    if (!window) return null;
    since = window;
    rest = rest.slice(0, m.index);
  }
  // A trailing reader: "…for my mix engineer", "…so my co-writer can catch up".
  if ((m = /,? (?:for|to send to|to share with|so) ((?:my|our|the|a|an) [\p{L}\p{N} '’-]{1,40}?)(?: can (?:catch up|follow|read it|see it))?$/iu.exec(rest))) {
    reader = m[1];
    rest = rest.slice(0, m.index);
  }
  const VERB = String.raw`(?:write up|write|make|create|generate|draft|put together|prepare|prep|do|give me|get me|i need|start)`;
  let project: string | undefined;
  let day: string | undefined;
  // A bare "session summary" stays project_summary; "make a session summary" asks for a document.
  if ((m = new RegExp(String.raw`^${VERB} (?:a |the |some |my |our )?(?:quick |short )?(?:${REPORT_DOC}|session summary)(?: (?:for|on|from|about|of) (.+?))?$`, 'iu').exec(rest))
      || (m = new RegExp(String.raw`^${REPORT_DOC}(?: (?:for|on|from|of) (.+?))?$`, 'iu').exec(rest))) {
    project = m[1];
    day = /\b(today|tonight|yesterday)['’]s session\b/i.exec(rest)?.[1];
  } else if ((m = new RegExp(String.raw`^(?:summari[sz]e|recap|write up|sum up|wrap up|document) (?:the |my |our )?(today|tonight|yesterday|last night)['’]s session(?: (?:for|on|in) (.+?))?$`, 'iu').exec(rest))) {
    day = m[1];
    project = m[2];
  } else if ((m = new RegExp(String.raw`^(?:summari[sz]e|recap|write up|sum up|wrap up|document) (?:the |my |our )?(last|latest) session(?: (?:for|on|in) (.+?))?$`, 'iu').exec(rest))) {
    day = 'last session';
    project = m[2];
  } else if ((m = /^(?:write up|recap|wrap up|document) (?:this|the|my|our) session$/i.exec(rest))
      || (reader && (m = /^(?:summari[sz]e|recap|sum up|write up|wrap up) (?:this|the|my|our) (?:session|project)$/i.exec(rest)))) {
    // "Summarize this session" alone stays project_summary; naming a reader or asking for a write-up makes it a note.
  } else {
    return null;
  }
  if (project && REPORT_READER.test(project) && !reader) { reader = project; project = undefined; }
  if (project && /^(?:this|the|my|our|current) (?:project|session)$/i.test(project)) project = undefined;
  if (day && !since) {
    const window = takeWindow(day, now);
    if (!window) return null;
    since = window;
  }
  const intent: AgentIntent = { tool: 'preview_session_report' };
  if (project) intent.project = project;
  if (since) intent.fields = { since };
  return intent;
}

// ── Fix list ──
// "fix", "left" and "to-do" ask what is still open, so they route to next_fixes. "What's new" and
// "What did Wavi notice?" ask for the log itself and stay recent_insights; "Summarize this project"
// stays project_summary; "What's missing in this project?" stays missing_dependencies.
const FIX_SUBJECT = String.raw`(?:this|the|my|our) (?:song|track|mix|project|session|beat|record|tune|master|one)`;

// Targets that are not a project, so the sentence keeps whatever it meant before the fix list
// (for example "What should I do with Maya's note?" still asks for a specific command): a
// collaborator's note or comment, a DAW, a streaming platform, or an audio file. Mirrored in the
// companion's WaviAgentCommand.swift.
const NOT_A_FIX_LIST_PROJECT = [
  /['’]s? (?:note|notes|comment|comments)[?!.]*$/i,
  /^(?:ableton(?: live)?|logic(?: pro(?: x)?)?|fl studio|pro tools|cubase|studio one|reaper|bitwig(?: studio)?)[?!.]*$/i,
  /^(?:spotify|apple music|youtube(?: music)?|tidal|soundcloud|amazon music)[?!.]*$/i,
  /\.(?:wav|aif|aiff|mp3|flac)[?!.]*$/i,
];

/**
 * Fix list: "What should I fix next?", "What's left on this song?", "What do I still need to fix?",
 * "What's left to do in Glass Harbor?", "Give me my fix list". `project` is the raw name when one is
 * said; "this song" and the like mean the selected project.
 */
export function matchNextFixesIntent(command: string): { tool: 'next_fixes'; project?: string } | null {
  const m = /^what should (?:i|we) (?:fix|work on|tackle|do)(?: (?:next|first|now))?(?: (?:in|on|for|with) (.+?))?$/i.exec(command)
    ?? /^what (?:do|should|would) (?:i|we) (?:still )?(?:need|have) to (?:fix|do|work on)(?: (?:in|on|for|with) (.+?))?(?: still)?$/i.exec(command)
    ?? /^what (?:else )?(?:still )?needs (?:fixing|to be fixed|work|doing)(?: (?:in|on|for|with) (.+?))?$/i.exec(command)
    ?? /^what(?:['’]s| is) (?:still )?left(?: to (?:do|fix))?(?: (?:in|on|for|with) (.+?))?$/i.exec(command)
    ?? /^(?:give me|show me|show|read me|what(?:['’]s| is)(?: on)?) (?:my |the )?(?:fix|to-?do) list(?: (?:for|in|on) (.+?))?$/i.exec(command)
    ?? /^(?:my |the )?fix list(?: (?:for|in|on) (.+?))?$/i.exec(command);
  if (!m) return null;
  const target = m[1]?.trim();
  if (!target || new RegExp(`^${FIX_SUBJECT}$`, 'i').test(target) || /^(?:this|the|my|current) project$/i.test(target)) return { tool: 'next_fixes' };
  // "What's left on the master bus?" names no project, and is not a fix list Wavi can rank.
  if (/^(?:this|that|the|my|our|a|an|it)\b/i.test(target)) return null;
  if (NOT_A_FIX_LIST_PROJECT.some(pattern => pattern.test(target))) return null;
  return { tool: 'next_fixes', project: target };
}

// ── Project changes ──
// "What changed in Glass Harbor?", "What changed since I published?", "What's new since I published v4?":
// what Studio recorded or measured since a published version (project_changes). "What's new in Glass
// Harbor?" and "Anything new in this project?" ask for the log of findings and stay recent_insights, a bare
// "What changed since v4?" keeps its diff_versions route, and anything naming a render, a version or a time
// ("What changed in the mix since v2?", "What changed since yesterday?") keeps its own tool. Mirrored in the
// companion's WaviAgentCommand.swift.
const PROJECT_CHANGED = String.raw`(?:what(?:['’]s| has)? changed|what(?:['’]s| is) different)`;
const PROJECT_CHANGED_OR_NEW = String.raw`(?:${PROJECT_CHANGED}|what(?:['’]s| is) new)`;
const SINCE_PUBLISHED = String.raw`since (?:i|we) (?:last )?published(?: it)?|since (?:the )?(?:last publish|last published version|published version)`;
const PROJECT_OF = String.raw`(?: (?:of|in|on|for) (.+))?`;
const PUBLISHED_VERSION = String.raw`(?: (?:v ?|version )(\d{1,3}))?`;
// JS `\b` is ASCII-only even with the `u` flag, so "Mix東京" or "Theó Harbor" would split at the accented or CJK
// letter. These lookarounds treat any letter, mark, digit or underscore as part of a word, as ICU's `\b` does in
// the companion's WaviAgentCommand.swift, so both matchers read the same names.
const WORD_START = String.raw`(?<![\p{L}\p{M}\p{N}_])`;
const WORD_END = String.raw`(?![\p{L}\p{M}\p{N}_])`;
const NOT_A_CHANGES_PROJECT = new RegExp(String.raw`${WORD_START}(?:since|between|mix|master|bounce|render|mixdown|premaster|stems?|takes?|versions?|v ?\d+)${WORD_END}`, 'iu');
const DETERMINER_START = new RegExp(String.raw`^(?:this|that|the|my|our|your|a|an|it|its|his|her|their)${WORD_END}`, 'iu');

/**
 * The project a "what changed" or "what's new" question names, or null when the words name something that is
 * not a project: a render, a version, a time, a collaborator's note, a DAW, a platform, an audio file, or a
 * phrase starting with "the", "my" and the like. "This project" and its kin mean the selected project.
 */
export function changesTarget(target: string | undefined): { project?: string } | null {
  const said = target?.trim();
  if (!said || /^(?:this|the|my|our|current) (?:project|session)$/i.test(said)) return {};
  if (DETERMINER_START.test(said)) return null;
  if (NOT_A_FIX_LIST_PROJECT.some(pattern => pattern.test(said))) return null;
  if (NOT_A_CHANGES_PROJECT.test(said)) return null;
  return { project: said };
}

export function matchProjectChangesIntent(command: string): { tool: 'project_changes'; project?: string; version?: string } | null {
  let m: RegExpExecArray | null;
  let target: string | undefined;
  let version: string | undefined;
  // "with" names a project only next to "since I published": "What changed with Maya?" asks about a person
  // (collaborator_activity, matched in matchAgentIntent), and the matcher can't tell a name from a project.
  if ((m = new RegExp(String.raw`^${PROJECT_CHANGED} (?:in|on) (.+?)(?: (?:${SINCE_PUBLISHED})${PUBLISHED_VERSION})?$`, 'iu').exec(command))
      || (m = new RegExp(String.raw`^${PROJECT_CHANGED_OR_NEW} (?:in|on|with) (.+?) (?:${SINCE_PUBLISHED})${PUBLISHED_VERSION}$`, 'iu').exec(command))) {
    target = m[1];
    version = m[2] ? String(Number(m[2])) : undefined;
  } else if ((m = new RegExp(String.raw`^${PROJECT_CHANGED} with (?:this|the|my|our|current) (?:project|session)$`, 'iu').exec(command))) {
    target = undefined;
  } else if ((m = new RegExp(String.raw`^${PROJECT_CHANGED_OR_NEW} since (?:i|we) (?:last )?published(?: it)?(?: (?:v ?|version )(\d{1,3}))?${PROJECT_OF}$`, 'iu').exec(command))
      || (m = new RegExp(String.raw`^${PROJECT_CHANGED_OR_NEW} since (?:the )?published (?:v ?|version )(\d{1,3})${PROJECT_OF}$`, 'iu').exec(command))
      || (m = new RegExp(String.raw`^${PROJECT_CHANGED_OR_NEW} since (?:v ?|version )(\d{1,3}) was published${PROJECT_OF}$`, 'iu').exec(command))) {
    version = m[1] ? String(Number(m[1])) : undefined;
    target = m[2];
  } else if ((m = new RegExp(String.raw`^${PROJECT_CHANGED_OR_NEW} since (?:the )?(?:last publish|last published version|published version)${PROJECT_OF}$`, 'iu').exec(command))) {
    target = m[1];
  } else {
    return null;
  }
  const named = changesTarget(target);
  if (!named) return null;
  return { tool: 'project_changes', ...(named.project ? { project: named.project } : {}), ...(version ? { version } : {}) };
}

// ── Note follow-up ──
// "Did I address Maya's note?", "Did I fix Maya's note on Glass Harbor?", "What changed since Maya's
// note?": a collaborator's newest open note against a newer local render, measured. Always names the
// author or a pronoun and the word note, comment or feedback, so "What did Maya say?" and "What did
// Maya change?" stay collaborator_activity, "Show the open notes" stays list_unresolved_comments and
// "What should I fix next?" stays next_fixes. Mirrored in the companion's WaviAgentCommand.swift.
// Apostrophes inside a name ("Maya O'Brien's note"), as the workflow matcher allows.
const FOLLOWUP_NAME = String.raw`(\p{L}[\p{L}\p{M}.'’-]*(?: \p{L}[\p{L}\p{M}.'’-]*)?)`;
// Possessives that are not a person: pronouns, times ("yesterday's note", "last week's note"), "the X"
// forms and the parts of a song or mix ("the kick's note", "vocal's note"). Same list in WaviAgentCommand.swift.
const FOLLOWUP_NOT_A_PERSON = [
  /^(?:i|we|you|me|us|my|our|your|his|her|their|it|its|this|that|the|a|an)$/i,
  /^(?:yesterday|today|tonight|tomorrow|tonite)$/i,
  /^(?:the|this|that|last|next|my|our|your|a|an) \S+$/i,
  /^(?:kick|snare|bass|vocals?|vox|drums?|synths?|pads?|leads?|hats?|hi-?hats?|mix|song|track|master)$/i,
];
const FOLLOWUP_NOTE = String.raw`(?:last |latest |newest |most recent )?(?:review )?(?:note|comment|feedback)`;
const FOLLOWUP_PROJECT = String.raw`(?: (?:on|in|for) (.+?))?`;
const FOLLOWUP_PATTERNS = [
  new RegExp(String.raw`^(?:did|have) (?:i|we) (?:address|addressed|fix|fixed|handle|handled|deal with|dealt with|take care of|taken care of|sort out|sorted out|get to|got to) ${FOLLOWUP_NAME}['’]s ${FOLLOWUP_NOTE}${FOLLOWUP_PROJECT}$`, 'iu'),
  new RegExp(String.raw`^what(?:['’]s| has| have)? changed since ${FOLLOWUP_NAME}['’]s ${FOLLOWUP_NOTE}${FOLLOWUP_PROJECT}$`, 'iu'),
];
const FOLLOWUP_PRONOUNS = [
  /^(?:did|have) (?:i|we) (?:address|addressed|fix|fixed|handle|handled|deal with|dealt with|take care of|taken care of|sort out|sorted out|get to|got to) (?:her|his|their) (?:last |latest |newest |most recent )?(?:review )?(?:note|comment|feedback)$/i,
  /^what(?:['’]s| has| have)? changed since (?:her|his|their) (?:last |latest |newest |most recent )?(?:review )?(?:note|comment|feedback)$/i,
];

/** Note follow-up: the author as said and, when one is named, the raw project. Null when the sentence is not one. */
export function matchNoteFollowupIntent(command: string): { tool: 'note_followup'; author?: string; project?: string; pronoun?: true } | null {
  if (FOLLOWUP_PRONOUNS.some(pattern => pattern.test(command))) return { tool: 'note_followup', pronoun: true };
  for (const pattern of FOLLOWUP_PATTERNS) {
    const m = pattern.exec(command);
    if (!m) continue;
    const author = m[1].trim();
    // "Did I fix my note" names nobody; "yesterday's note" and "the kick's note" are not a collaborator's.
    if (FOLLOWUP_NOT_A_PERSON.some(pattern => pattern.test(author))) return null;
    const target = m[2]?.trim();
    if (!target || /^(?:this|the|my|current) (?:project|song|track|mix|session)$/i.test(target)) return { tool: 'note_followup', author };
    return { tool: 'note_followup', author, project: target };
  }
  return null;
}

// ── Reply draft ──
// "Draft a reply to Maya's note", "Write back to Maya", "Help me reply to Maya on Glass Harbor", "Draft a
// reply to her note": note_followup's facts worded as a reply the producer sends themselves. Needs a
// drafting verb (draft, write, compose, help me reply), so "Did I address Maya's note?" stays
// note_followup, "What did Maya say?" collaborator_activity and "Resolve Maya's notes" the workflow.
// Mirrored in the companion's WaviAgentCommand.swift.
const REPLY_LEAD = String.raw`(?:(?:draft|write|compose|prepare|start|make) (?:a |an |my )?(?:quick |short )?(?:reply|response|answer) to|write back to|help me (?:reply|respond|write back|answer) to)`;
// The possessive form first: the name pattern allows apostrophes ("Maya O'Brien"), so without it
// "Maya's note" would read as a two-word name.
const REPLY_PATTERNS = [
  new RegExp(String.raw`^${REPLY_LEAD} ${FOLLOWUP_NAME}['’]s ${FOLLOWUP_NOTE}${FOLLOWUP_PROJECT}$`, 'iu'),
  new RegExp(String.raw`^${REPLY_LEAD} ${FOLLOWUP_NAME}${FOLLOWUP_PROJECT}$`, 'iu'),
];
const REPLY_PRONOUN = new RegExp(String.raw`^${REPLY_LEAD} (?:her|him|them|their|his)(?: ${FOLLOWUP_NOTE})?$`, 'iu');
const REPLY_NO_AUTHOR = new RegExp(String.raw`^${REPLY_LEAD} (?:the|this|that|a|my) ${FOLLOWUP_NOTE}$`, 'iu');

// When the reply is for: "Write back to Maya tomorrow" is Maya, not "Maya tomorrow". Stripped only when
// it comes right after the author or the note words; after "on Glass Harbor" it stays part of the
// project as said. Same word list in WaviAgentCommand.swift.
const REPLY_TIME = / (?:today|tonight|tomorrow|later|now|this (?:week|weekend))$/iu;

/** Reply draft: the author as said and, when one is named, the raw project; or a question when nobody is named. */
export function matchReplyDraftIntent(command: string): { tool: 'draft_note_reply'; author?: string; project?: string; pronoun?: true } | { clarify: string } | null {
  const untimed = command.replace(REPLY_TIME, '');
  if (REPLY_PRONOUN.test(command) || REPLY_PRONOUN.test(untimed)) return { tool: 'draft_note_reply', pronoun: true };
  if (REPLY_NO_AUTHOR.test(command) || REPLY_NO_AUTHOR.test(untimed)) return { clarify: 'Whose note? For example “Draft a reply to Maya’s note”.' };
  let m: RegExpExecArray | null = null;
  if (untimed !== command) {
    for (const pattern of REPLY_PATTERNS) if ((m = pattern.exec(untimed))) break;
    // A time after a project ("on Glass Harbor tonight", or a project named "Later") is left to the plain match below.
    if (m && (m[2] !== undefined || / (?:on|in|for)$/iu.test(untimed))) m = null;
  }
  if (!m) for (const pattern of REPLY_PATTERNS) if ((m = pattern.exec(command))) break;
  if (!m) return null;
  const author = m[1].trim();
  // "Write back to me", "Draft a reply to the label" or "to yesterday's note" names no collaborator, and
  // "Maya's message" is a possessive the note words did not match, not a name.
  if (FOLLOWUP_NOT_A_PERSON.some(pattern => pattern.test(author)) || /^(?:me|myself|everyone|everybody|all)$/i.test(author)
    || /['’]s(?:\s|$)/u.test(author)) return null;
  const target = m[2]?.trim();
  if (!target || /^(?:this|the|my|current) (?:project|song|track|mix|session)$/i.test(target)) return { tool: 'draft_note_reply', author };
  return { tool: 'draft_note_reply', author, project: target };
}

// ── Send readiness ──
// "Is v5 ready to send?", "Can I send this mix to Maya?", "Ready to send Glass Harbor?", "What's left before
// I send this?": a read-only checklist for the newest full render. It never sends anything, so the action
// "Send v5 to Maya" is answered with a question that says so. Matched after Delivery Check, Stem Check and
// Mix Check, so "Is it ready to send to the label?", "Are my stems ready to send?" and "ready for Spotify" keep
// their tools; a platform or delivery word as the recipient is left to them ("Ready to send to the label" stays
// unmatched, as before send readiness). Mirrored in the companion's WaviAgentCommand.swift.
const SEND_RENDER = String.raw`(?:(?:the|my|our|this|that) (?:latest |newest |new |current |final )?(?:mix|master|mixdown|bounce|render|track|song|version)|this|it|that)`;
const SEND_VERSION = String.raw`(?:(?:the |my |this )?(?:mix |master |bounce |render )?(?:v ?|version )(\d{1,3}))`;
// The render or a version first, then a project name. Group 1: the version number, group 2: the project.
const SEND_SUBJECT = String.raw`(?:${SEND_VERSION}|${SEND_RENDER}|(.+?))`;
const SEND_TO = String.raw`(?: (?:to|over to) (\p{L}[\p{L}\p{M}.'’-]*(?: \p{L}[\p{L}\p{M}.'’-]*)?))?`;
const SEND_PATTERNS = [
  new RegExp(String.raw`^(?:is|are) ${SEND_SUBJECT} (?:ready|good to go|good|ok|okay|all set) to send${SEND_TO}$`, 'iu'),
  new RegExp(String.raw`^(?:can|could|should) (?:i|we) send ${SEND_SUBJECT}${SEND_TO}$`, 'iu'),
  // "Ready to send to Maya": "to Maya" is the recipient, never a subject called "to Maya".
  new RegExp(String.raw`^ready to send(?: (?!(?:to|over to) )${SEND_SUBJECT})?${SEND_TO}$`, 'iu'),
  new RegExp(String.raw`^what(?:['’]s| is) (?:still )?left (?:to (?:do|check|fix) )?before (?:i|we) send ${SEND_SUBJECT}${SEND_TO}$`, 'iu'),
  new RegExp(String.raw`^what (?:should|do) (?:i|we) (?:need to )?(?:check|do|fix) before (?:i|we) send ${SEND_SUBJECT}${SEND_TO}$`, 'iu'),
];
const SEND_ACTION = new RegExp(String.raw`^send (${SEND_VERSION.replace('(\\d{1,3})', '\\d{1,3}')}|${SEND_RENDER}) (?:to|over to) (\p{L}[\p{L}\p{M}.'’-]*(?: \p{L}[\p{L}\p{M}.'’-]*)?)$`, 'iu');

/**
 * Send readiness: the version, the raw project and the recipient as said, a pronoun recipient, or a
 * question for the action "Send v5 to Maya". Null when the sentence is not one, or names a platform or a
 * delivery destination that Mix Check or Delivery Check answers.
 */
export function matchSendReadinessIntent(command: string): { tool: 'send_readiness'; version?: string; project?: string; author?: string; pronoun?: true } | { clarify: string } | null {
  // A trailing time word is not part of the recipient's name ("Can I send it to Maya yet?").
  command = command.replace(/ (?:yet|now|today|tonight|tomorrow)$/i, '');
  const action = SEND_ACTION.exec(command);
  if (action) {
    const who = action[2].trim();
    if (PRONOUNS.test(who) || FOLLOWUP_NOT_A_PERSON.some(pattern => pattern.test(who)) || resolveTarget(who) || deliveryPreset(who)) return null;
    return { clarify: `Wavi can’t send mixes yet. Ask “Is ${action[1].trim()} ready to send to ${who}?”, or “Prepare ${action[1].trim()} for ${who}” to put a copy in Wavi Outbox.` };
  }
  let m: RegExpExecArray | null = null;
  for (const pattern of SEND_PATTERNS) if ((m = pattern.exec(command))) break;
  if (!m) return null;
  const version = m[1] ? String(Number(m[1])) : undefined;
  const named = m[2]?.trim();
  const recipient = m[3]?.trim();
  // "this project" is the selected one; "the kick", "my vocal" and "everything" name no project, and
  // "the stems" belong to Stem Check.
  const project = named && /^(?:this|the|my|current) (?:project|session)$/i.test(named) ? undefined : named;
  if (project && /^(?:the|my|our|this|that|a|an|these|those|all|every|everything|stems?|it all)\b/i.test(project)) return null;
  if (!recipient) return { tool: 'send_readiness', ...(version ? { version } : {}), ...(project ? { project } : {}) };
  if (/^(?:her|him|them)$/i.test(recipient)) return { tool: 'send_readiness', ...(version ? { version } : {}), ...(project ? { project } : {}), pronoun: true };
  // A platform or a delivery destination is Mix Check's or Delivery Check's question, not a collaborator's.
  if (resolveTarget(recipient) || deliveryPreset(recipient) || /^(?:me|myself|us|everyone|everybody|all|you)$/i.test(recipient)) return null;
  const author = FOLLOWUP_NOT_A_PERSON.some(pattern => pattern.test(recipient)) ? undefined : recipient;
  return { tool: 'send_readiness', ...(version ? { version } : {}), ...(project ? { project } : {}), ...(author ? { author } : {}) };
}

// ── Send package ──
// "Prepare v5 for Maya", "Get Glass Harbor ready to send to Maya", "Package the mix for Maya", "Put together a
// send for Maya": the local half of sending. After the producer approves the preview, Studio copies the newest
// full render, the reply draft and the send checklist into "Wavi Outbox" in the project folder. It sends nothing.
// Matched after send readiness, and the workflows, the FL Studio package and Delivery Check keep their phrases:
// a platform, a delivery destination, a mix engineer, a DAW or a release is never the recipient here.
// Mirrored in the companion's WaviAgentCommand.swift.
const PACKAGE_RECIPIENT = String.raw`(\p{L}[\p{L}\p{M}.'’-]*(?: \p{L}[\p{L}\p{M}.'’-]*)?)`;
const PACKAGE_SEND = String.raw`(?:a |the |my )?send(?: package| folder)?`;
const PACKAGE_PATTERNS = [
  // A send with no subject: "Put together a send for Maya", "Prepare a send package".
  new RegExp(String.raw`^(?:prepare|prep|put together|make|build|assemble) ${PACKAGE_SEND}()()(?: for ${PACKAGE_RECIPIENT})?$`, 'iu'),
  new RegExp(String.raw`^(?:prepare|prep) ${SEND_SUBJECT} (?:to send )?(?:for|to send to) ${PACKAGE_RECIPIENT}$`, 'iu'),
  new RegExp(String.raw`^get ${SEND_SUBJECT} ready (?:to send )?(?:for|to) ${PACKAGE_RECIPIENT}$`, 'iu'),
  new RegExp(String.raw`^package (?:up )?${SEND_SUBJECT} (?:to send )?(?:for|to send to) ${PACKAGE_RECIPIENT}$`, 'iu'),
];
// Things a producer prepares that are not a render: other tools' work, or no project at all.
const NOT_A_SEND_SUBJECT = /\b(?:notes?|reports?|session|stems?|hand-?off|handover|links?|recipes?|chains?|samples?|plugins?|checklists?|comments?|release)\b/i;

/**
 * Send package: the version, the raw project and the recipient as said, or a pronoun recipient. Null when the
 * sentence is not one, or names a platform, a delivery destination, a mix engineer or a DAW as the recipient.
 */
export function matchSendPackageIntent(command: string): { tool: 'prepare_send_package'; version?: string; project?: string; author?: string; pronoun?: true } | null {
  // A trailing time word is not part of the recipient's name ("Prepare v5 for Maya tomorrow").
  command = command.replace(/ (?:now|today|tonight|tomorrow)$/i, '');
  let m: RegExpExecArray | null = null;
  for (const pattern of PACKAGE_PATTERNS) if ((m = pattern.exec(command))) break;
  if (!m) return null;
  const version = m[1] ? String(Number(m[1])) : undefined;
  const named = m[2]?.trim();
  const recipient = m[3]?.trim();
  // The subject as said: the matcher does not know project names. The composer resolves it exactly, then
  // without one trailing "mix", "song", "track" or "session" (sendPackageProject); "Prepare dinner for Maya"
  // matches no project and nothing is previewed.
  const project = named && /^(?:this|the|my|current) project$/i.test(named) ? undefined : named;
  if (project && (/^(?:the|my|our|this|that|a|an|these|those|all|every|everything|stems?|it all)\b/i.test(project) || NOT_A_SEND_SUBJECT.test(project))) return null;
  const fields = { ...(version ? { version } : {}), ...(project ? { project } : {}) };
  if (!recipient) return { tool: 'prepare_send_package', ...fields };
  if (/^(?:her|him|them)$/i.test(recipient)) return { tool: 'prepare_send_package', ...fields, pronoun: true };
  if (PRONOUNS.test(recipient) || resolveTarget(recipient) || deliveryPreset(recipient)
      || /\b(?:mix(?:ing)? engineer|mixer|engineer|mastering|master(?:ing)? engineer|release|collaborator|producer|me|myself|us|everyone|everybody|all|you)\b/i.test(recipient)
      || dawIdFromName(recipient.replace(/^(?:an?|the) /i, '')) || FOLLOWUP_NOT_A_PERSON.some(pattern => pattern.test(recipient))) return null;
  return { tool: 'prepare_send_package', ...fields, author: recipient };
}

// ── Project-scoped measuring commands ──
// "Check my mix in Glass Harbor", "Check delivery for Glass Harbor", "Compare the last two mixes in Glass Harbor":
// a Mix Check, Delivery Check or Mix Version Compare phrase followed by "in", "for" or "on" and a project name.
// The words after the last such word that leave a phrase those matchers route are the project; the platform,
// delivery, problem, measurement, listening, pronoun and time words ("for Spotify", "for clipping", "for true peak",
// "on headphones", "for you", "for now") are never a project, so those phrases keep what they meant or fall back.
// "in Glass Harbor for Spotify" is the project, then what to measure it for. Mirrored in the companion's
// WaviAgentCommand.swift.
const SCOPED_TOOLS = new Set(['check_mix', 'check_delivery', 'compare_mix_versions']);
const NOT_A_SCOPED_PROJECT = [
  new RegExp(String.raw`^(?:him|them|me|us)${WORD_END}`, 'iu'),
  /^(?:spotify|apple(?: music)?|itunes|youtube(?: music)?|yt|tidal|amazon(?: music)?|soundcloud|ebu(?: r128)?|r128|broadcast|tv|club|cd|loud(?: master)?|dj|vinyl)$/iu,
  new RegExp(String.raw`${WORD_START}(?:mastering|premaster|pre-master|labels?|deliver(?:y|ed|ing|able)?|distribution|distributors?|distro|dsps?|release)${WORD_END}`, 'iu'),
  new RegExp(String.raw`^(?:clipping|clips|distortion|overs|peaks|dc offset|phase|mono|loudness|levels?|lufs|mixing|review|feedback)${WORD_END}`, 'iu'),
  // Platforms Wavi has no loudness reference for, and where the mix will be heard: still not a project.
  /^(?:streaming|radio|tiktok|tik tok|deezer|bandcamp|instagram|reels|beatport|pandora|podcasts?|headphones|earbuds|airpods|speakers|monitors|car|phones?|laptops?)$/iu,
  // What Mix Check measures, said as the thing to check for.
  /^(?:true peaks?|peak|headroom|balance|stereo(?: width| image)?|width|low end|bass|dynamics|crest factor|noise|mud|harshness|sibilance)$/iu,
  /^(?:you|it|myself|ourselves|she|he|they|her)$/iu,
  /^(?:now|today|tonight|tomorrow|later|soon|(?:this|next) (?:week|weekend|morning|afternoon|evening))$/iu,
  /["“”]/u,
];
// A trailing time word is not part of the name ("Check my mix for Maya tomorrow"), as for the send package recipient.
const TRAILING_TIME_WORD = / (?:now|today|tonight|tomorrow)$/iu;

function notAScopedProject(name: string): boolean {
  return !!resolveTarget(name) || NOT_A_SCOPED_PROJECT.some(pattern => pattern.test(name));
}

/** The project a scoped measuring phrase names: `{}` for "this project", null when the words are not a project. */
export function scopedMeasuringTarget(target: string): { project?: string } | null {
  const named = changesTarget(target.replace(TRAILING_TIME_WORD, ''));
  if (!named?.project) return named;
  return notAScopedProject(named.project) ? null : named;
}

/**
 * "Glass Harbor for Spotify": the project, then the words that say what to measure it for. Null when the words
 * after the last "for" or "on" are not such words, so "Night for Day" stays one name.
 */
function splitScopedMeasuringFor(said: string): { project: string; forWords: string } | null {
  const last = [...said.matchAll(/ (?:for|on) /giu)].pop();
  if (!last) return null;
  const forWords = said.slice(last.index! + last[0].length);
  if (!notAScopedProject(forWords.replace(/^(?:the|my) /iu, ''))) return null;
  return { project: said.slice(0, last.index), forWords: last[0] + forWords };
}

function scopedMeasuringRoute(base: string): AgentIntent | null {
  const intent = matchDeliveryIntent(base) ?? matchMixVersionsIntent(base) ?? matchMixCheckIntent(base);
  return intent && 'tool' in intent && SCOPED_TOOLS.has(intent.tool) ? intent : null;
}

/**
 * The measuring phrase once the project is known, with what follows the name: nothing, a trailing time word, or
 * "for"/"on" and the words that say what to measure it for (the same rule as splitScopedMeasuringFor). Null when the
 * words after the name are anything else, so a name is only taken whole.
 */
function scopedMeasuringWithRest(base: string, rest: string): AgentIntent | null {
  if (!rest || REST_IS_TIME_WORD.test(rest)) return scopedMeasuringRoute(base);
  const forWords = /^ (?:for|on) (.+)$/iu.exec(rest);
  if (!forWords || !notAScopedProject(forWords[1].replace(/^(?:the|my) /iu, ''))) return null;
  const baseIntent = scopedMeasuringRoute(base);
  return scopedMeasuringRoute(base + rest) ?? (baseIntent?.tool === 'check_mix' ? baseIntent : null);
}
// What may follow a listed name and still leave it at the end of the phrase: one trailing time word.
const REST_IS_TIME_WORD = new RegExp(`^${TRAILING_TIME_WORD.source}`, 'iu');

// "Check the mix in “Master Plan”": a quoted name is the project exactly as quoted, whatever words it holds. The
// closing quote must end the sentence or be followed by a space, so an apostrophe inside ‘Maya’s Song’ stays in it.
// Case-insensitive like every other scope word ("In “Master Plan”"), as the companion's expression is.
const QUOTED_SCOPE = / (?:in|for|on) (?:"(.+?)"|“(.+?)”|‘(.+?)’|'(.+?)')(?=$| )/giu;
// Hidden and control characters a quoted name may carry from a paste (bidi overrides, zero-width spaces). They are
// dropped, so the project named is the one the producer can see; the companion drops the same set.
const HIDDEN_IN_NAME = /[\u0000-\u001f\u007f-\u009f\u200b\u200e\u200f\u2028-\u202e\u2060-\u2069\ufeff]/gu;

// Whitespace as both matchers read it: JavaScript's \s plus U+0085, which is Swift's isWhitespace plus U+FEFF, so a
// sentence or a listed name holding either splits into the same words in Studio and the companion.
const SPACE_RUN = /[\s\u0085]+/gu;
const EDGE_SPACES = /^[\s\u0085]+|[\s\u0085]+$/gu;
export const collapseSpaces = (value: string) => value.replace(EDGE_SPACES, '').replace(SPACE_RUN, ' ');

// HIDDEN_IN_NAME without the characters both matchers read as spaces (tab to carriage return, U+0085, U+2028, U+2029,
// U+FEFF): a zero-width space, bidi mark or control character said inside or at the edge of a name, quoted or not, is
// dropped before the fold, so "Café\u200b" is Café here and in the companion. The spaces stay word breaks.
const HIDDEN_IN_FOLD = /[\u0000-\u0008\u000e-\u001f\u007f-\u0084\u0086-\u009f\u200b\u200e\u200f\u202a-\u202e\u2060-\u2069]/gu;

/**
 * How a said name is compared with a listed one: the composer's resolveAgentProject rule (NFKC, case-insensitive),
 * with a final sigma folded to σ, after hidden characters (HIDDEN_IN_FOLD) are dropped. JavaScript lowercases a
 * word-final Σ to ς and Swift's lowercased() does not, so without that fold "ΟΔΟΣ" would match in Studio and not in
 * the companion. Edge spaces are trimmed by code point (EDGE_SPACES), never with a combining mark after them. Mirrored
 * in canonicalProjectName there.
 */
export const foldProjectName = (value: string) =>
  value.replace(HIDDEN_IN_FOLD, '').normalize('NFKC').toLowerCase().replace(/ς/gu, 'σ').replace(EDGE_SPACES, '');

// The combining diacritical mark blocks (U+0300-036F, 1AB0-1AFF, 1DC0-1DFF, 20D0-20FF, FE20-FE2F): accents, not the
// vowel signs other scripts write as marks, so stripping them never merges two words of those scripts.
const COMBINING_DIACRITICS = /[\u0300-\u036f\u1ab0-\u1aff\u1dc0-\u1dff\u20d0-\u20ff\ufe20-\ufe2f]/gu;
/**
 * The second, looser comparison a name falls back to only when the fold finds no project: the fold, then decomposed
 * with the combining diacritics removed and ß read as ss, so "cafe" finds a lone "Café" and "strasse" a lone "Straße".
 * Used only by resolveAgentProject (and through it sendPackageProject) after the exact fold finds nothing, and only
 * when exactly one project matches. Mirrored in the companion's WaviAgentCommand.looseProjectName.
 */
export const looseProjectName = (value: string) =>
  foldProjectName(value).normalize('NFD').replace(COMBINING_DIACRITICS, '').replace(/ß/gu, 'ss').normalize('NFC');

// How many characters of a project name an answer shows, counted in code points (Swift's unicodeScalars).
const PROJECT_NAME_SHOWN_LIMIT = 80;
/**
 * A project name as an answer shows it: hidden and control characters (HIDDEN_IN_NAME) dropped, edge spaces trimmed,
 * and capped at 80 code points with "…", so a pasted or hostile name cannot hide text, reorder it or flood the line.
 * Never an id or a path. Mirrored in the companion's WaviAgentCommand.shownProjectName.
 */
const cleanProjectName = (name: string) => name.replace(HIDDEN_IN_NAME, '').replace(EDGE_SPACES, '');
export const shownProjectName = (name: string) => {
  const visible = Array.from(cleanProjectName(name));
  return visible.length > PROJECT_NAME_SHOWN_LIMIT ? `${visible.slice(0, PROJECT_NAME_SHOWN_LIMIT).join('')}…` : visible.join('');
};

/** Projects whose names fold to one: they cannot be told apart by name. Mirrored in the companion's WaviAgentCommand.swift. */
export const DUPLICATE_PROJECT_NAME_QUESTION = (name: string) =>
  `More than one project is named “${shownProjectName(name)}”. Select the one you mean in Wavi Studio, then ask without the name.`;

// At most this many candidate names are listed; the rest are counted.
const PROJECT_CANDIDATES_SHOWN = 5;
const SAY_IT_EXACTLY = 'Say the name exactly as it is spelled, or select the project in Wavi Studio and ask without the name.';

/**
 * Two names count as one in an answer when they fold to one once hidden characters and edge spaces are dropped. Taken
 * from the whole name, before shownProjectName cuts it at 80 code points: two long names that differ only after that
 * point are listed as two even though both show the same 80 characters and "…" (rare; select the project in Studio).
 */
const shownNameKey = (name: string) => foldProjectName(cleanProjectName(name));

/**
 * The answer when a said name finds two or more projects at resolveAgentProject's deciding step, so nothing runs.
 * Listed names that look the same once shown (shownNameKey: folded, hidden characters dropped) count once. One such name left: the
 * duplicate question, with the name as said when it folds to the listed one, else as listed ("cafe" for two "Café").
 * Several: "“Cafè” could be “Café” or “Cafe”." with at most five names, then "and N more". Names only, never ids.
 * Mirrored in the companion's WaviAgentCommand.ambiguousProjectNameAnswer.
 */
export function ambiguousProjectNameAnswer(said: string, listedNames: readonly string[]): string {
  const distinct: string[] = [];
  const seen = new Set<string>();
  for (const name of listedNames) {
    const key = shownNameKey(name);
    if (!seen.has(key)) {
      seen.add(key);
      distinct.push(name);
    }
  }
  if (distinct.length <= 1) {
    const listed = distinct[0] ?? said;
    return DUPLICATE_PROJECT_NAME_QUESTION(shownNameKey(said) === shownNameKey(listed) ? said : listed);
  }
  const shown = distinct.slice(0, PROJECT_CANDIDATES_SHOWN).map(name => `“${shownProjectName(name)}”`);
  const more = distinct.length - shown.length;
  return more
    ? `“${shownProjectName(said)}” matches ${distinct.length} projects: ${shown.join(', ')} and ${more} more. ${SAY_IT_EXACTLY}`
    : `“${shownProjectName(said)}” could be ${shown.slice(0, -1).join(', ')} or ${shown[shown.length - 1]}. ${SAY_IT_EXACTLY}`;
}

/** Two different listed names fit equally ("for YouTube for Spotify" with projects YouTube and Spotify). Mirrored too. */
export const WHICH_PROJECT_QUESTION = (names: readonly string[]) =>
  `Which project did you mean: ${names.slice(0, -1).map(name => `“${name}”`).join(', ')} or “${names[names.length - 1]}”? Put the name in quotes, or select it in Wavi Studio and ask without the name.`;

/** A listed name that is also what to check for, when the two readings cannot be offered as a choice. Mirrored too. */
export const PROJECT_OR_TARGET_QUESTION = (name: string) =>
  `“${name}” is a project name and also something to check for. Put the name in quotes to check that project, or select a project in Wavi Studio and ask without the name.`;

type ScopedMeasuringMatch = { intent: AgentIntent; asListed: boolean } | MeaningChoice | { clarify: string };

// "this project", "the project", "my project", "the selected project": the selected project, never a listed name
// spelled that way. Quotes still reach a project literally named "This Project".
const DEIXIS_NAME = /^(?:(?:this|the|my|current) (?:project|session)|the selected project)$/u;

// One entry per spelling as folded: names that fold to the same words share it, with every list index they hold, so
// a list of many duplicates costs no more than one name and still asks which project.
type ListedName = { listed: string; indexes: number[]; words: string[] };
type ListedNames = Map<string, ListedName[]>;
// Each listed name folded once and kept by its first word, so a call looks only at names whose first word is said
// after a scope word. Kept per list: the composer passes the same array to every check of one render, and
// knownProjectNames.ts keeps one array until the list changes.
const listedNamesCache = new WeakMap<readonly string[], ListedNames>();

function listedNamesByFirstWord(knownProjects: readonly string[]): ListedNames {
  const cached = listedNamesCache.get(knownProjects);
  if (cached) return cached;
  const byFirstWord: ListedNames = new Map();
  const bySpelling = new Map<string, ListedName>();
  knownProjects.forEach((name, index) => {
    if (typeof name !== 'string') return;
    const listed = name.replace(EDGE_SPACES, '');
    if (!listed) return;
    const words = listed.split(SPACE_RUN).map(foldProjectName);
    if (words.some(word => !word) || DEIXIS_NAME.test(words.join(' '))) return;
    const key = words.join(' ');
    const same = bySpelling.get(key);
    if (same) { same.indexes.push(index); return; }
    const entry = { listed, indexes: [index], words };
    bySpelling.set(key, entry);
    const bucket = byFirstWord.get(words[0]);
    if (bucket) bucket.push(entry); else byFirstWord.set(words[0], [entry]);
  });
  listedNamesCache.set(knownProjects, byFirstWord);
  return byFirstWord;
}

// While a choice's own options are checked, a nested choice counts as a failure, so checking never recurses.
let checkingChoiceOptions = false;

/** A listed name said whole from word `first`: where it ends, and the words as said ("Help." when the dot is part of it). */
type ListedSpan = { name: ListedName; end: number; said: string };

/**
 * The listed names said whole starting at word `first` of a sentence split on single spaces (`folded` is each word
 * folded). Compared word by word, the last word first since it differs between most names that share a first word.
 * `terminal` is the sentence's last punctuation without ? and !: a name ending the sentence is compared with it first
 * ("Help." before "Help"). Shared by every route that reads listed names, and mirrored in the companion.
 */
function listedNamesAt(words: readonly string[], folded: readonly string[], first: number, byFirstWord: ListedNames, terminal: string): ListedSpan[] {
  const lastWord = words.length - 1;
  const dottedLast = terminal ? foldProjectName(words[lastWord] + terminal) : '';
  const names = [...(byFirstWord.get(folded[first]) ?? []), ...(terminal && first === lastWord ? byFirstWord.get(dottedLast) ?? [] : [])];
  const spans: ListedSpan[] = [];
  for (const name of names) {
    const end = first + name.words.length;
    if (end > words.length) continue;
    const leading = name.words.length - 1;
    const lastSaid = folded[end - 1];
    const dotted = !!terminal && end === words.length && name.words[leading] === dottedLast && name.words[leading] !== lastSaid;
    if (!dotted && name.words[leading] !== lastSaid) continue;
    let offset = 1;
    while (offset < leading && name.words[offset] === folded[first + offset]) offset++;
    if (offset < leading) continue;
    spans.push({ name, end, said: words.slice(first, end).join(' ') + (dotted ? terminal : '') });
  }
  return spans;
}

/**
 * Whether a choice's option, said as a new sentence, routes exactly as `expected` with `project`: the same tool,
 * project, fields and context. The check every choice runs before it is shown, so an option never runs something else
 * than its label says. A nested choice counts as a failure.
 */
function optionRoutesAs(command: string, expected: AgentIntent, project: string | undefined, knownProjects: readonly string[]): boolean {
  const wasChecking = checkingChoiceOptions;
  checkingChoiceOptions = true;
  try {
    const answer = matchAgentIntent(command, false, new Date(), knownProjects);
    return !!answer && 'tool' in answer && answer.tool === expected.tool && answer.project === project
      && answer.context === expected.context && JSON.stringify(answer.fields ?? {}) === JSON.stringify(expected.fields ?? {});
  } finally {
    checkingChoiceOptions = wasChecking;
  }
}

/**
 * A listed project named after a scope word, read with the names Studio knows. The longest listed name that follows
 * "in", "for" or "on" and leaves a routed measuring phrase wins, even when it holds measuring or target words ("Master
 * Plan", "Loud Room", "Spotify Session", "Night for Day"). Two listed projects that both fit ask rather than guess.
 * A name that is itself a target after "for" or "on" ("Check the mix for Spotify" with a project named Spotify, "for
 * true peak" with one named True Peak) can mean either, so the producer chooses. `terminal` is the sentence's last
 * punctuation without ? and !: a name at the end of the sentence is compared with it first ("Help." before "Help"),
 * the rule resolveAgentProject applies to a name.
 */
function knownProjectMatch(command: string, knownProjects: readonly string[], terminal: string): ScopedMeasuringMatch | null {
  type Candidate = { listed: string; listedIndexes: number[]; said: string; base: string; split: string; rest: string; intent: AgentIntent };
  const byFirstWord = listedNamesByFirstWord(knownProjects);
  if (!byFirstWord.size) return null;
  const words = command.split(' ');
  const folded = words.map(foldProjectName);
  const wordStarts: number[] = [];
  words.reduce((offset, word) => { wordStarts.push(offset); return offset + word.length + 1; }, 0);
  const routes = new Map<string, AgentIntent | null>();
  const routeWithRest = (base: string, rest: string) => {
    const key = `${base}\u0000${rest}`;
    if (!routes.has(key)) routes.set(key, scopedMeasuringWithRest(base, rest));
    return routes.get(key)!;
  };
  const candidates: Candidate[] = [];
  for (const split of command.matchAll(/ (?:in|for|on) /giu)) {
    const base = command.slice(0, split.index);
    const first = wordStarts.indexOf(split.index! + split[0].length);
    if (first < 0) continue;
    for (const { name, end, said } of listedNamesAt(words, folded, first, byFirstWord, terminal)) {
      const rest = end < words.length ? ' ' + words.slice(end).join(' ') : '';
      const intent = routeWithRest(base, rest);
      if (intent) candidates.push({ listed: name.listed, listedIndexes: name.indexes, said, base, split: split[0], rest, intent });
    }
  }
  if (!candidates.length) return null;
  const longest = Math.max(...candidates.map(candidate => candidate.said.length));
  const best = candidates.filter(candidate => candidate.said.length === longest);
  if (new Set(best.flatMap(candidate => candidate.listedIndexes)).size > 1) {
    const distinct = [...new Map(best.map(candidate => [foldProjectName(candidate.listed), candidate.listed])).values()];
    return { clarify: distinct.length > 1 ? WHICH_PROJECT_QUESTION(distinct) : DUPLICATE_PROJECT_NAME_QUESTION(best[0].said) };
  }
  const chosen = best[best.length - 1];
  const intent: AgentIntent = { ...chosen.intent, project: chosen.listed };
  if (!/^ (?:for|on) $/iu.test(chosen.split) || !(chosen.rest === '' || REST_IS_TIME_WORD.test(chosen.rest)) || !notAScopedProject(chosen.said)) {
    return { intent, asListed: true };
  }
  // The name is also what to check for. The other reading keeps the time word, and is the target on the selected
  // project when the phrase reads one ("for Spotify now"), or the plain Mix Check when only the project reading
  // routed ("for true peak": Mix Check measures it anyway). A Delivery Check or compare never drops the words.
  const targetReading = scopedMeasuringRoute(chosen.base + chosen.split + chosen.said + chosen.rest) ?? scopedMeasuringRoute(chosen.base + chosen.split + chosen.said);
  const plainMixCheck = !targetReading && chosen.intent.tool === 'check_mix' ? scopedMeasuringRoute(chosen.base) : null;
  const otherReading = targetReading ?? plainMixCheck;
  if (!otherReading || checkingChoiceOptions) return { clarify: PROJECT_OR_TARGET_QUESTION(chosen.listed) };
  const choice: MeaningChoice = { chooseMeaning: {
    question: `Did you mean the project “${chosen.listed}”, or ${chosen.said} in the selected project?`,
    options: [
      { label: `The project “${chosen.listed}”`, detail: 'Measures that project', command: `${chosen.base}${chosen.split}“${chosen.listed}”${chosen.rest}`,
        aliases: ['project', 'the project', `project ${chosen.listed}`, `${chosen.listed} project`].map(meaningAnswerText) },
      targetReading
        ? { label: `${chosen.said} in the selected project`, detail: `Reads “${chosen.said}” as what to check for`,
          command: `${chosen.base}${chosen.split}${chosen.said} in this project${chosen.rest}`, aliases: ['selected project', 'this project', 'selected'] }
        : { label: `${chosen.said} in the selected project`, detail: `A Mix Check of the selected project, reading “${chosen.said}” as not a project`,
          command: `${chosen.base} in this project${chosen.rest}`, aliases: ['selected project', 'this project', 'selected'] },
    ],
  } };
  // Each option must route exactly the way its label says, or the choice would run something else than chosen.
  const [projectOption, selectedOption] = choice.chooseMeaning.options;
  if (!optionRoutesAs(projectOption.command, chosen.intent, chosen.listed, knownProjects)
      || !optionRoutesAs(selectedOption.command, otherReading, undefined, knownProjects)) {
    return { clarify: PROJECT_OR_TARGET_QUESTION(chosen.listed) };
  }
  return choice;
}

function scopedMeasuringMatch(command: string, knownProjects: readonly string[], terminal: string): ScopedMeasuringMatch | null {
  for (const quoted of command.matchAll(QUOTED_SCOPE)) {
    const name = (quoted[1] ?? quoted[2] ?? quoted[3] ?? quoted[4]).replace(HIDDEN_IN_NAME, '').replace(EDGE_SPACES, '');
    if (!name) continue;
    const intent = scopedMeasuringWithRest(command.slice(0, quoted.index), command.slice(quoted.index! + quoted[0].length));
    if (intent) return { intent: { ...intent, project: name }, asListed: true };
  }
  const known = knownProjects.length ? knownProjectMatch(command, knownProjects, terminal) : null;
  if (known) return known;
  const intent = heuristicScopedMeasuringIntent(command);
  return intent ? { intent, asListed: false } : null;
}

/**
 * A measuring phrase for a named project. `knownProjects` is the project names Studio lists, when the caller has
 * them: a quoted name wins, then the longest listed name, then the word rules below (which cannot reach a name that
 * holds a measuring or target word). `terminal` is the sentence's last punctuation, without ? and !.
 */
export function matchScopedMeasuringIntent(command: string, knownProjects: readonly string[] = [], terminal = ''): AgentIntent | MeaningChoice | { clarify: string } | null {
  const match = scopedMeasuringMatch(command, knownProjects, terminal);
  return match && 'intent' in match ? match.intent : match;
}

function heuristicScopedMeasuringIntent(command: string): AgentIntent | null {
  const splits = [...command.matchAll(/ (?:in|for|on) /giu)].reverse();
  for (const split of splits) {
    const base = command.slice(0, split.index);
    const said = command.slice(split.index! + split[0].length);
    // "in Glass Harbor for Spotify": the target goes with the measuring phrase when that phrase reads one. A Mix Check
    // that reads none keeps the project and leaves the words out ("for true peak": it measures that anyway); a
    // Delivery Check or compare does not, because dropping "for the label" would check against another spec.
    const withFor = splitScopedMeasuringFor(said);
    const forProject = withFor ? scopedMeasuringTarget(withFor.project) : null;
    if (withFor && forProject?.project) {
      const baseIntent = scopedMeasuringRoute(base);
      const intent = scopedMeasuringRoute(base + withFor.forWords) ?? (baseIntent?.tool === 'check_mix' ? baseIntent : null);
      if (intent) return { ...intent, project: forProject.project };
    }
    const named = scopedMeasuringTarget(said);
    if (!named) continue;
    const intent = scopedMeasuringRoute(base);
    if (!intent) continue;
    return named.project ? { ...intent, project: named.project } : intent;
  }
  return null;
}

// ── Known project names in the other scoped routes ──
// The fix list, project changes, recent insights, send readiness, the send package, note follow-up and the reply draft
// read a project from their own words, so each refuses names holding words it reserves ("What changed in Master Plan?",
// "Is The Wall ready to send?", "Prepare Spotify Session for Maya"). A quoted or listed name is tried in the project's
// place first: the name's words are swapped for NAME_SLOT, a word no route reserves, and the route's own matcher runs
// on that sentence. Only when it reads NAME_SLOT as the whole project is the name the project, so each route keeps its
// own grammar and nothing else in the sentence changes meaning. Mirrored in the companion's WaviAgentCommand.swift.
const NAME_SLOT = 'Wavinamedproject';
// A quoted name anywhere in the sentence, bounded by spaces or its ends (group 1 is the space before it). As for the
// measuring phrases, the closing quote must end the sentence or be followed by a space, so ‘Maya’s Song’ keeps its apostrophe.
const QUOTED_NAME = /(^| )(?:"(.+?)"|“(.+?)”|‘(.+?)’|'(.+?)')(?=$| )/gu;
// Words that point at the selected project or at a render, never a listed name spelled that way ("this song", "that
// one", "it", "everything"). Quotes still reach a project literally named "This Song".
const ROUTE_DEIXIS = /^(?:(?:this|that|these|those|current)(?: .+)?|it|its|it all|all of it|everything)$/u;
// "my song", "the wall", "every mix": words the routes read as the selected project, or refuse, but that a listed name can be.
const DETERMINER_LED = /^(?:the|my|our|your|a|an|his|her|their|all|every) /u;
// The most listed spans one sentence may hold. A real sentence holds a few; only an adversarial list ("x", "x x", "x x x",
// ... said as one long run) passes this, and then the routes keep their own readings, as they would without the list
// (a quoted name still works). Without it every span is slotted through every route. Mirrored too.
const MAX_LISTED_SPANS = 64;

/** A listed name that could also mean the selected project, asked before a route that writes. Mirrored too. */
export const PROJECT_OR_SELECTED_QUESTION = (name: string) =>
  `“${name}” is a project name and could also mean the selected project. Put the name in quotes to use that project, or select it in Wavi Studio and ask without the name.`;

/** A the/my listed name before a route that writes, where the words had no reading of their own ("the stems"). Mirrored too. */
export const QUOTE_PROJECT_NAME_QUESTION = (name: string) =>
  `“${name}” is a project name, but those words could mean something else here. Put the name in quotes to use that project.`;

/** A name said in a sentence: the sentence around it, the name as listed (or as quoted), and the words as said. */
type SentenceName = { before: string; after: string; listed: string; indexes: number[]; said: string; spoken: string; folded: string };
type SentenceNames = { quoted: SentenceName[]; listed: SentenceName[] };

/**
 * Every quoted name, and every listed name said whole after the first word, in one sentence. Computed once per sentence.
 * Past MAX_LISTED_SPANS listed spans, none are kept.
 */
function sentenceNames(command: string, knownProjects: readonly string[], terminal: string): SentenceNames {
  if (foldProjectName(command).includes(foldProjectName(NAME_SLOT))) return { quoted: [], listed: [] };
  const quoted: SentenceName[] = [];
  for (const m of command.matchAll(QUOTED_NAME)) {
    const name = (m[2] ?? m[3] ?? m[4] ?? m[5]).replace(HIDDEN_IN_NAME, '').replace(EDGE_SPACES, '');
    if (!name) continue;
    quoted.push({ before: command.slice(0, m.index! + m[1].length), after: command.slice(m.index! + m[0].length), listed: name, indexes: [],
      said: name, spoken: name, folded: foldProjectName(name) });
  }
  const listed: SentenceName[] = [];
  const byFirstWord = listedNamesByFirstWord(knownProjects);
  if (byFirstWord.size) {
    const words = command.split(' ');
    const folded = words.map(foldProjectName);
    for (let first = 1; first < words.length; first++) {
      for (const { name, end, said } of listedNamesAt(words, folded, first, byFirstWord, terminal)) {
        const foldedName = name.words.join(' ');
        if (ROUTE_DEIXIS.test(foldedName)) continue;
        if (listed.length === MAX_LISTED_SPANS) return { quoted, listed: [] };
        listed.push({ before: words.slice(0, first).join(' ') + ' ', after: end < words.length ? ' ' + words.slice(end).join(' ') : '',
          listed: name.listed, indexes: name.indexes, said, spoken: words.slice(first, end).join(' '), folded: foldedName });
      }
    }
  }
  return { quoted, listed };
}

/** What a route needs from matchAgentIntent: the sentence's names (computed on first use), the project as said, the list. */
type NameContext = { names: () => SentenceNames; said: (value?: string) => string | undefined; knownProjects: readonly string[] };
type ProjectRouteMatch = { tool: string; project?: string };

/**
 * One scoped route with quoted and listed names. `match` is the route's own matcher, `present` turns its answer into the
 * intent with a project. A quoted name wins. Then the longest listed name that the route reads as the whole project;
 * two that fit equally ask. A route that already read a project keeps it unless the listed name is that project said
 * whole, so nothing that ran on one project starts running on another. A route that read the selected project ("What
 * should I fix next in my song?") switches only to a listed name starting with the/my/our and the like ("My Song"), and
 * only when everything else it read stays the same ("Is the v5 ready to send?" keeps version 5 with a listed "The V5").
 * A route that writes (`asksBeforeDeixis`) asks before using any listed name spelled that way: a choice between the name
 * and the selected project when the route read the selected project, with both options checked to route as labelled,
 * and otherwise a request to quote the name ("Prepare the stems for Maya" never offers "this project").
 */
function namedProjectRoute<T extends ProjectRouteMatch>(
  command: string,
  match: (command: string) => T | { clarify: string } | null,
  present: (matched: T, project: string | undefined) => AgentIntent,
  context: NameContext,
  asksBeforeDeixis = false,
): AgentIntent | MeaningChoice | { clarify: string } | null {
  const old = match(command);
  if (old && 'clarify' in old) return old;
  const plain = () => old ? present(old, context.said(old.project)) : null;
  const names = context.names();
  if (!names.quoted.length && !names.listed.length) return plain();
  const slotted = (name: SentenceName) => {
    const answer = match(name.before + NAME_SLOT + name.after);
    return answer && !('clarify' in answer) && answer.project === NAME_SLOT ? answer : null;
  };
  for (const name of names.quoted) {
    const answer = slotted(name);
    if (answer) return present(answer, name.listed);
  }
  // Longest first: the spans of one length are slotted together, and the first length where any slots is the best (in
  // the sentence's order, so ties and duplicates ask as before). Shorter spans are never slotted.
  const byLength = [...names.listed].sort((a, b) => b.said.length - a.said.length);
  let best: { name: SentenceName; answer: T }[] = [];
  for (let start = 0; start < byLength.length && !best.length; ) {
    let end = start;
    while (end < byLength.length && byLength[end].said.length === byLength[start].said.length) end++;
    best = byLength.slice(start, end).flatMap(name => { const answer = slotted(name); return answer ? [{ name, answer }] : []; });
    start = end;
  }
  if (!best.length) return plain();
  // Compared with the words as said, without the sentence's dot, as the route read them ("Help" for a listed "Help.").
  const sameWords = (a: string, b: string) => foldProjectName(a).split(SPACE_RUN).join(' ') === foldProjectName(b).split(SPACE_RUN).join(' ');
  if (old?.project !== undefined && !best.some(candidate => sameWords(candidate.name.spoken, old.project!))) return plain();
  // The route read these words as the selected project or a version: "v5" stays that, "my song" can be a listed name,
  // but only when the name reading keeps everything else ("the v5" with a listed "The V5" stays version 5).
  const sameRest = (answer: T) => JSON.stringify(present(answer, undefined)) === JSON.stringify(present(old!, undefined));
  if (old && old.project === undefined && !best.some(candidate => DETERMINER_LED.test(candidate.name.folded) && sameRest(candidate.answer))) return plain();
  if (new Set(best.flatMap(candidate => candidate.name.indexes)).size > 1) {
    const distinct = [...new Map(best.map(candidate => [candidate.name.folded, candidate.name.listed])).values()];
    return { clarify: distinct.length > 1 ? WHICH_PROJECT_QUESTION(distinct) : DUPLICATE_PROJECT_NAME_QUESTION(best[0].name.said) };
  }
  const chosen = best[best.length - 1];
  const intent = present(chosen.answer, chosen.name.listed);
  // Before a write, "my song" or "the stems" may still mean the selected project, even where this route alone has no
  // other reading, so a listed name spelled that way asks unless it was quoted.
  if (!asksBeforeDeixis || old?.project !== undefined || !DETERMINER_LED.test(chosen.name.folded)) return intent;
  const { listed, said } = chosen.name;
  // The selected project is offered only when the route itself read it; words it refused ("the label") ask for quotes.
  if (!old) return { clarify: QUOTE_PROJECT_NAME_QUESTION(listed) };
  const selected = present(old, undefined);
  if (checkingChoiceOptions) return { clarify: PROJECT_OR_SELECTED_QUESTION(listed) };
  const choice: MeaningChoice = { chooseMeaning: {
    question: `Did you mean the project “${listed}”, or the selected project?`,
    options: [
      { label: `The project “${listed}”`, detail: 'Uses that project', command: `${chosen.name.before}“${listed}”${chosen.name.after}`,
        aliases: ['project', 'the project', `project ${listed}`, `${listed} project`].map(meaningAnswerText) },
      { label: 'The selected project', detail: `Reads “${said}” as the selected project`, command: `${chosen.name.before}this project${chosen.name.after}`,
        aliases: ['selected project', 'this project', 'selected'] },
    ],
  } };
  const [projectOption, selectedOption] = choice.chooseMeaning.options;
  if (!optionRoutesAs(projectOption.command, intent, listed, context.knownProjects)
      || !optionRoutesAs(selectedOption.command, selected, undefined, context.knownProjects)) {
    return { clarify: PROJECT_OR_SELECTED_QUESTION(listed) };
  }
  return choice;
}

/** Send readiness and the send package as intents: the project, then the recipient and version as fields. */
const presentSendIntent = (tool: 'send_readiness' | 'prepare_send_package') =>
  (send: { version?: string; author?: string; pronoun?: true }, named: string | undefined): AgentIntent => {
    const fields = { ...(send.author ? { author: send.author } : {}), ...(send.version ? { version: send.version } : {}) };
    return { tool, ...(named ? { project: named } : {}), ...(Object.keys(fields).length ? { fields } : {}),
      ...(send.pronoun ? { context: 'collaborator' as const } : {}) };
  };

/** Note follow-up and the reply draft as intents: a pronoun is the verified collaborator, otherwise the author as said. */
const presentNoteIntent = (tool: 'note_followup' | 'draft_note_reply') =>
  (note: { author?: string; pronoun?: true }, named: string | undefined): AgentIntent => note.pronoun ? { tool, context: 'collaborator' }
    : named ? { tool, project: named, fields: { author: note.author! } } : { tool, fields: { author: note.author! } };

/**
 * Recent insights for a project: "What did Wavi notice in Glass Harbor?", "What's new in Glass Harbor?", or the same
 * log for the selected project ("What's new?", "Anything new in this project?"). Anchored so "What's new in the latest
 * mix?" stays a version compare (matched earlier). Null when the sentence is not one.
 */
export function matchRecentInsightsIntent(command: string): { tool: 'recent_insights'; project?: string } | null {
  let m: RegExpExecArray | null;
  if ((m = /^what (?:did|has) (?:wavi|you) (?:notice|noticed|find|found|spot|spotted)(?: (?:in|on|for) (.+))?$/i.exec(command))) {
    return m[1] ? { tool: 'recent_insights', project: m[1] } : { tool: 'recent_insights' };
  }
  if (/^what(?:['’]s| is) new(?: (?:in|on|with) (?:this|the|my) (?:project|session))?$/i.test(command)
      || /^(?:is there )?anything new(?: (?:in|on|with) (?:this|the|my) (?:project|session))?$/i.test(command)
      || /^what (?:happened|changed|did i miss) while i was (?:away|out|gone)$/i.test(command)) {
    return { tool: 'recent_insights' };
  }
  // "What's new in Glass Harbor?", "Anything new in Glass Harbor?": the same log, for the project named.
  if ((m = /^what(?:['’]s| is) new (?:in|on|with) (.+)$/i.exec(command)) || (m = /^(?:is there )?anything new (?:in|on|with) (.+)$/i.exec(command))) {
    const named = changesTarget(m[1]);
    if (named?.project) return { tool: 'recent_insights', project: named.project };
  }
  return null;
}

/**
 * `knownProjects`: the project names Studio lists, when the caller has them (the composer, and the window's answers to
 * main through knownProjectNames.ts). Only the project-scoped measuring phrases read them, so a listed name holding a
 * measuring or target word ("Master Plan", "Loud Room") can be named there.
 */
export function matchAgentIntent(raw: string, pinnedRoom = false, now: Date = new Date(), knownProjects: readonly string[] = []): AgentIntent | MeaningChoice | { clarify: string } | null {
  // Hidden characters (HIDDEN_IN_FOLD: zero-width spaces, bidi marks, controls) carry no words: dropped from the whole
  // sentence first, as the companion's route does, so an unquoted "Café\u200b" is the name Café in both apps.
  const collapsed = collapseSpaces(raw.replace(HIDDEN_IN_FOLD, ''));
  if (collapsed && containsSelfCorrection(collapsed)) return { clarify: 'You changed course partway through. Say the one request you want.' };
  const trailing = /[.!?]*$/.exec(collapsed)?.[0] ?? '';
  const text = removeSpokenFillers(collapsed.replace(/^please /i, '').replace(/[.!?]+$/, '')) + trailing;
  if (!text || text.length > 500) return null;
  const command = text.replace(/[.!?]+$/, '');
  const project = (value?: string) => value && !/^(?:(?:this|the|my|current) project)$/i.test(value)
    ? value + text.slice(command.length) : undefined;
  let m: RegExpExecArray | null;
  if ((m = /^(?:find|show(?: me)?|what is) (?:the )?(?:latest|newest|most recent) (?:version|revision)(?: (?:of|for|in) (.+))?$/i.exec(command))) {
    return { tool: 'find_latest_version', project: project(m[1]) };
  }
  // ── Workflows: fixed step lists, proposed first when any step writes or publishes ──
  // The mix hand-off comes first so "prep the handoff for the mixer" is not the DAW handoff.
  const mixHandoff = matchMixHandoffIntent(command);
  if (mixHandoff) return mixHandoff;
  if (/^(?:prepare|prep|set up|get ready for) (?:this|the|my|today['’]s) session$/i.test(command) || /^get (?:this|the|my) session ready$/i.test(command)) {
    return { tool: 'run_workflow', fields: { workflow: 'session_preparation' } };
  }
  if ((m = /^(?:work|go) through (\p{L}[\p{L}\p{M}.'’-]*(?: \p{L}[\p{L}\p{M}.'’-]*)?)['’]s (?:review )?notes$/iu.exec(command))
      || (m = /^(?:resolve|address) (\p{L}[\p{L}\p{M}.'’-]*(?: \p{L}[\p{L}\p{M}.'’-]*)?)['’]s (?:review )?notes$/iu.exec(command))) {
    return PRONOUNS.test(m[1]) ? { tool: 'run_workflow', context: 'collaborator', fields: { workflow: 'review_note_resolution' } }
      : { tool: 'run_workflow', fields: { workflow: 'review_note_resolution', author: m[1] } };
  }
  if (/^(?:resolve|work through|go through|address) (?:her|his|their) (?:review )?notes$/i.test(command)) {
    return { tool: 'run_workflow', context: 'collaborator', fields: { workflow: 'review_note_resolution' } };
  }
  if (/^(?:resolve|work through|go through|address) (?:the |my |these )?(?:review )?notes$/i.test(command)) {
    return { clarify: 'Whose notes? For example “Work through Maya’s notes”.' };
  }
  if ((m = /^(?:prepare|prep|set up|start) (?:a |the )?(?:collaborator )?handoff(?: (?:to|for|in) (.+))?$/i.exec(command))
      || (m = /^hand (?:this|the project|it) off(?: (?:to|for|in) (.+))?$/i.exec(command))) {
    if (!m[1] || /^(?:a |my |the )?(?:collaborator|producer|engineer|mixer)$/i.test(m[1])) return { tool: 'run_workflow', fields: { workflow: 'collaborator_handoff' } };
    const targetDaw = dawIdFromName(m[1].replace(/^(?:an?|the) /i, '').replace(/ users?$/i, ''));
    return targetDaw ? { tool: 'run_workflow', fields: { workflow: 'collaborator_handoff', targetDaw } }
      : { clarify: 'Hand off for which DAW? Wavi knows Ableton Live, FL Studio, REAPER, Logic Pro and Pro Tools.' };
  }
  if (/^(?:prepare|prep|get) (?:this|the project|it|this project) (?:ready )?for release$/i.test(command)
      || /^(?:check|run) (?:the )?release (?:readiness|checks?)$/i.test(command)
      || /^is (?:this|it|the project) ready (?:to|for) release$/i.test(command)) {
    return { tool: 'run_workflow', fields: { workflow: 'release_preparation' } };
  }
  if (/^(?:inspect|check|audit) (?:the |my |this project['’]s )?(?:missing )?dependencies$/i.test(command)) {
    return { tool: 'run_workflow', fields: { workflow: 'missing_dependency_inspection' } };
  }
  // ── Session Report: a hand-off note, previewed first; the file is written only after Approve ──
  const reportIntent = matchSessionReportIntent(command, now);
  if (reportIntent) return reportIntent.project ? { ...reportIntent, project: project(reportIntent.project) } : reportIntent;
  // ── Stem Pack Check: the stem set before it goes to a mix engineer, ahead of takes and delivery ──
  const stemIntent = matchStemCheckIntent(command);
  if (stemIntent) return stemIntent;
  // ── Take Review: measures the producer's own takes; never judges a performance ──
  const takeIntent = matchTakeReviewIntent(command, now);
  if (takeIntent) return takeIntent;
  // ── A measuring command for a named project, before the unscoped matchers below so "Check the master for
  // distribution in Glass Harbor" keeps the project instead of reading it as part of the preset ──
  // The sentence's last punctuation without ? and !, which a name at the end may hold ("Help."), as project() keeps it.
  const nameTerminal = text.slice(command.length).replace(/[?!]+$/, '');
  const scoped = scopedMeasuringMatch(command, knownProjects, nameTerminal);
  if (scoped && !('intent' in scoped)) return scoped;
  if (scoped) {
    const scopedIntent = scoped.intent;
    // A quoted or listed name is the project as written; only a name read from the words keeps the sentence's last
    // punctuation, as every other named tool's does.
    const named = !scopedIntent.project ? undefined : scoped.asListed ? scopedIntent.project : project(scopedIntent.project)?.replace(/[?!]+$/, '');
    const { project: _said, ...unscoped } = scopedIntent;
    return named ? { ...unscoped, project: named } : unscoped;
  }
  // ── Delivery Check: a render against a delivery spec, before Mix Check so "the label" is not a platform ──
  const deliveryIntent = matchDeliveryIntent(command);
  if (deliveryIntent) return deliveryIntent;
  // ── Mix Version Compare: two of the producer's own renders, before references and Mix Check ──
  const versionsIntent = matchMixVersionsIntent(command);
  if (versionsIntent) return versionsIntent;
  // ── Mix Check: measures the producer's own render; never alters audio ──
  const mixIntent = matchMixCheckIntent(command);
  if (mixIntent) return mixIntent;
  // The remaining scoped routes read quoted and listed names first (namedProjectRoute). A question mark is the question,
  // not part of a project name said in the words; a trailing dot may be (see resolveAgentProject).
  let sentence: SentenceNames | undefined;
  const names: NameContext = { names: () => (sentence ??= sentenceNames(command, knownProjects, nameTerminal)),
    said: value => value ? project(value)?.replace(/[?!]+$/, '') : undefined, knownProjects };
  // ── Send readiness: a checklist for the newest full render before it goes out; sends nothing ──
  const send = namedProjectRoute(command, matchSendReadinessIntent, presentSendIntent('send_readiness'), names);
  if (send) return send;
  // ── Send package: previewed first; after Approve, a copy and two text files in Wavi Outbox; sends nothing. It writes,
  // so a listed name that could also mean the selected project asks first ──
  const sendPackage = namedProjectRoute(command, matchSendPackageIntent, presentSendIntent('prepare_send_package'), names, true);
  if (sendPackage) return sendPackage;
  // ── Plugin chain recipes: export previews first; checking is read-only ──
  if ((m = /^(?:share|export|save) (?:the |my |this )?(.+?) (?:plugin |fx |effects? )?chain$/i.exec(command))
      || (m = /^(?:share|export|save) (?:the |my |this )?(?:plugin |fx |effects? )?chain (?:on|from|for|of) (?:the |my )?(.+?)(?: track| channel)?$/i.exec(command))) {
    const track = m[1].replace(/ (?:track|channel)$/i, '');
    if (/^(?:this|that|the|my|plugin|fx)$/i.test(track)) return { clarify: 'Which track’s chain? For example “Share the vocal chain”.' };
    return { tool: 'export_plugin_recipe', fields: { track } };
  }
  if ((m = /^(?:can|could) (?:i|we|someone|they) (?:rebuild|recreate|use|load) (this|that|the|my) (?:(.+?) )?(?:plugin |fx )?chain in (.+)$/i.exec(command))
      || (m = /^check (this|that|the) (?:plugin )?recipe (?:for|in|against) (.+)$/i.exec(command))
      || (m = /^check (?:the )?(.+?\.wavi-recipe\.json) (?:for|in|against) (.+)$/i.exec(command))) {
    const recipeFile = /\.wavi-recipe\.json$/i.test(m[1]) ? m[1] : undefined;
    const track = !recipeFile && m.length === 4 ? m[2] : undefined;
    const targetDaw = dawIdFromName(m[m.length - 1].replace(/^(?:an?|the) /i, ''));
    if (!targetDaw) return { clarify: 'Rebuild it in which DAW? Wavi knows Ableton Live, FL Studio, REAPER, Logic Pro and Pro Tools.' };
    if (recipeFile) return { tool: 'check_plugin_recipe', fields: { path: recipeFile, targetDaw } };
    if (track) return { tool: 'check_plugin_recipe', fields: { track, targetDaw } };
    return { tool: 'check_plugin_recipe', context: 'recipe', fields: { targetDaw } };
  }
  // ── Project intelligence (read-only) ──
  // ── Sample Scout: the producer's own indexed library, never a download or generation ──
  const sampleIntent = matchSampleIntent(command);
  if (sampleIntent) return sampleIntent;
  if ((m = /^what(?:['’]s| has| have)? changed since (yesterday|today|this morning|last week)$/i.exec(command))) {
    const since = sinceCutoff(m[1], now);
    if (since) return { tool: 'diff_versions', fields: { since } };
  }
  if (/^compare (?:this|the current|the latest) version (?:with|to|against) the (?:previous|last|prior|older) (?:one|version)$/i.test(command)
      || /^compare the (?:last|latest) two versions$/i.test(command)) {
    return { tool: 'diff_versions' };
  }
  if (/^(?:which|what) plugins (?:am i|are we|is this project|is this session) missing$/i.test(command)
      || /^(?:am i|are we) missing any (?:plugins|plug-ins|samples|files)$/i.test(command)
      || /^what(?:['’]s| is) missing (?:in|from) (?:this|the|my) (?:project|session)$/i.test(command)
      || /^(?:which|what) (?:files|samples|plugins|plug-ins|dependencies) are missing$/i.test(command)) {
    return { tool: 'missing_dependencies' };
  }
  if ((m = /^what(?:['’]s| is) (?:preventing|stopping|keeping|blocking) (?:this|the|my)(?: (?:project|session))? from opening in (.+)$/i.exec(command))
      || (m = /^(?:can|why can(?:['’]t|not)) (?:i|we|someone) open (?:this|the|my)(?: (?:project|session))? in (.+)$/i.exec(command))
      || (m = /^why can(?:['’]t|not) (.+?) open (?:this|the|my) (?:project|session)$/i.exec(command))) {
    const target = m[1].replace(/^(?:an?|the) /i, '');
    if (/^(?:another|a different|other) daw$/i.test(target)) return { tool: 'cross_daw_blockers' };
    const targetDaw = dawIdFromName(target);
    return targetDaw ? { tool: 'cross_daw_blockers', fields: { targetDaw } }
      : { clarify: 'Which DAW? Wavi knows Ableton Live, FL Studio, REAPER, Logic Pro and Pro Tools.' };
  }
  if (/^(?:summari[sz]e|give me a summary of|catch me up on) (?:this|the|my) (?:session|project)$/i.test(command)
      || /^what(?:['’]s| is) in this (?:project|session)$/i.test(command)
      || /^(?:session|project) summary$/i.test(command)) {
    return { tool: 'project_summary' };
  }
  // ── Reply draft: note_followup's facts worded as a reply; nothing is sent ──
  const reply = namedProjectRoute(command, matchReplyDraftIntent, presentNoteIntent('draft_note_reply'), names);
  if (reply) return reply;
  // ── Note follow-up: a collaborator's newest open note against a newer local render, measured ──
  const followup = namedProjectRoute(command, matchNoteFollowupIntent, presentNoteIntent('note_followup'), names);
  if (followup) return followup;
  // ── Fix list: ranks what Studio already measured or read this run; measures nothing new ──
  // Before recent insights: "What's left" asks for a to-do list, "What's new" for a log of findings.
  const fixList = namedProjectRoute(command, matchNextFixesIntent, (_fixes, named) => named ? { tool: 'next_fixes', project: named } : { tool: 'next_fixes' }, names);
  if (fixList) return fixList;
  // ── Project changes: what Studio recorded or measured since a published version ──
  const changes = namedProjectRoute(command, matchProjectChangesIntent, (found, named) =>
    ({ tool: 'project_changes', ...(named ? { project: named } : {}), ...(found.version ? { fields: { version: found.version } } : {}) }), names);
  if (changes) return changes;
  // ── Recent insights: what Studio's background checks already found this run; measures nothing new ──
  const insights = namedProjectRoute(command, matchRecentInsightsIntent, (_found, named) => named ? { tool: 'recent_insights', project: named } : { tool: 'recent_insights' }, names);
  if (insights) return insights;
  if (/^what (?:did|have) \p{L}+ (?:and|&) \p{L}+ (?:change|changed|do|done|say|said)(?: .+)?$/iu.test(command)) {
    return { clarify: 'One collaborator at a time. Ask “What did Maya change?”, then ask about the next person.' };
  }
  // "What changed with Maya?" asks about a person, never a project named Maya (matchProjectChangesIntent leaves
  // "with" alone). One word only: "What changed with Glass Harbor?" could be either, so it asks nothing of anyone.
  if ((m = /^what(?:['’]s| has)? changed with (\p{L}[\p{L}\p{M}.'’-]*)$/iu.exec(command))
      && !/^(?:you|i|we|it|this|that|us|me|the|my|our|your|a|an|its|their)$/i.test(m[1])) {
    return PRONOUNS.test(m[1]) ? { tool: 'collaborator_activity', context: 'collaborator' }
      : { tool: 'collaborator_activity', fields: { author: m[1] } };
  }
  if ((m = /^what (?:did|has) (\p{L}[\p{L}\p{M}.'’-]*(?: \p{L}[\p{L}\p{M}.'’-]*)?) (?:change|changed|do|done|say|said|note|noted|leave|left)(?: (?:on|in|to) (?:this|the) (?:project|version|mix|session))?$/iu.exec(command))
      && !/^(?:you|i|we|it|this|that)$/i.test(m[1])) {
    return PRONOUNS.test(m[1]) ? { tool: 'collaborator_activity', context: 'collaborator' }
      : { tool: 'collaborator_activity', fields: { author: m[1] } };
  }
  // "Find the harmony she returned" only resolves inside a bound Room, where Studio can
  // verify the sender. Elsewhere Wavi needs the name to offer the note-or-stem choice.
  if ((m = /^(?:find|get|show(?: me)?) (?:the |that )?(\p{L}[\p{L}\p{N}-]*) (?:she|he|they) (?:sent|returned|sent back|shared|uploaded)$/iu.exec(command))) {
    return pinnedRoom ? { tool: 'find_room_contribution', context: 'collaborator', fields: { track: m[1].toLowerCase() } }
      : { clarify: `Whose ${m[1].toLowerCase()}? Say the collaborator’s name, or open the pinned Room so Studio can verify who sent it.` };
  }
  const contribution = pinnedRoom ? typedRoomContribution(command, null) : null;
  if (contribution) return { tool: contribution.tool, fields: {
    author: String(contribution.arguments.author), track: String(contribution.arguments.track),
  } };
  const choice = senderPhraseChoice(command);
  if (choice) return choice;
  // Mirrors WaviAgentCommand.swift. Studio's stem search covers the project index; the
  // companion says so on the receipt instead of implying a per-version search.
  if ((m = /^(?:find|show(?: me)?|locate) (?:the )?(\p{L}[\p{L}\p{N}-]*(?: \p{L}[\p{L}\p{N}-]*)??)(?: stems?| files?)? (?:on|in|from|for) (?:this|the current|the latest) version$/iu.exec(command))) {
    const role = m[1].toLowerCase();
    if (!role.split(' ').some(word => reviewWords.has(word) || word === 'latest' || word === 'mix')) return { tool: 'find_stem', fields: { role } };
  }
  // Studio's diff compares the two newest confirmed versions; the receipt names them.
  if (/^what(?:['’]s| has| have)? changed since (?:the )?(?:v ?\d+|version \d+|the first version|first version)$/i.test(command)) {
    return { tool: 'diff_versions' };
  }
  if (/^(?:find|show(?: me)?|locate|list) (?:(?:all(?: the)?|the|an?) )?stems?(?: (?:from|in|for) .+)?$/i.test(command)) return { clarify: 'Which stem role? Try “Show me all the vocal stems.”' };
  if ((m = /^(?:find|show(?: me)?|locate|list) (?:(?:all(?: the)?|the|an?) )?(.+?) (stems?)(?: (?:from|in|for) (.+))?$/i.exec(command))) {
    return { tool: m[2].toLowerCase() === 'stems' ? 'list_stems' : 'find_stem', project: project(m[3]), fields: { role: m[1] } };
  }
  if (/^(?:(?:show me )?what changed between|compare|diff) (?:these|those) two (?:versions|revisions)$/i.test(command)) {
    return { tool: 'diff_versions', context: 'versionPair' };
  }
  if ((m = /^(?:(?:show me )?what changed between|compare|diff|tell me the difference between) (?:the )?(?:last|latest|most recent) two (?:versions|revisions)(?: (?:of|in|for) (.+))?$/i.exec(command))) {
    return { tool: 'diff_versions', project: project(m[1]) };
  }
  if ((m = /^open (?:(?:this|the|my|current) project|(.+?)) in ableton(?: live)?$/i.exec(command))) {
    return { tool: 'open_in_ableton', project: m[1] };
  }
  if ((m = /^(?:take me to|go to|jump to|open|show(?: me)?) (.+?)(?:['’]s|s) (?:(?:latest|newest|most recent) )?(?:comment|note)$/i.exec(command))) {
    return { tool: 'navigate_to_comment', fields: { author: m[1] } };
  }
  // The note option of the sender-phrase choice. Like the Swift typed route, send the whole
  // request as a note query so Studio matches the author and topic together.
  // "Maya's note about the bass" keeps the author pattern above from reading "Maya's bas" + "s note".
  if (/^(?:take me to|go to|jump to) \p{L}[\p{L}\p{M}.-]*['’]s note about (?:the )?\p{L}[\p{L}\p{N} -]*$/iu.test(command)) {
    return { tool: 'navigate_to_comment', fields: { query: command } };
  }
  if ((m = /^where did ([\p{L}]+) want (?:the )?(.+?) (louder|quieter|softer)$/iu.exec(command))) {
    return { tool: 'navigate_to_comment', fields: { query: `Jump to ${m[1]}'s note about ${m[2]} ${m[3]}` } };
  }
  if ((m = /^go to that (?:(.+) )?feedback$/i.exec(command))) return { tool: 'navigate_to_comment', context: 'note', topic: m[1] };
  if ((m = /^(?:play|listen to) (?:the|that) (?:section|part) (.+?) (?:mentioned|commented on)$/i.exec(command))) {
    if (/^(?:she|he|they)$/i.test(m[1])) return { tool: 'play_section', context: 'note' };
    return { tool: 'play_section', fields: { author: m[1] } };
  }
  if (/^(?:play|listen to) (?:this|that|the current) (?:section|part|spot)$/i.test(command)) {
    return { tool: 'play_section', context: 'note' };
  }
  if ((m = /^(?:play|start playback) (?:from|at) (\d{1,3}:[0-5]\d)(?: (?:in|on|of) (.+))?$/i.exec(command))) {
    return { tool: 'play_section', project: project(m[2]), fields: { position: m[1] } };
  }
  if ((m = /^(?:show(?: me)?|list|find) (?:the )?(?:unresolved|open) (?:comments|notes)(?: (?:in|for|on) (.+))?$/i.exec(command))) {
    return { tool: 'list_unresolved_comments', project: project(m[1]) };
  }
  if ((m = /^(?:create|make|generate) (?:a )?private (?:share )?lin[kc] (?:with|for|including) (?:the )?(?:(?:latest|newest) mix and )?stems(?: (?:from|in|for) (.+))?$/i.exec(command))) {
    return { tool: 'create_private_link', project: project(m[1]) };
  }
  // "Make a private review link for this version": the link preview names the version it pins
  // and nothing is created until the producer confirms. Mirrors Wavi Agent.
  if (/^(?:create|make|generate) (?:a )?private (?:review |share )?lin[kc](?: (?:for|of) (?:this|the latest|the current) (?:version|mix))?$/i.test(command)) {
    return { tool: 'create_private_link' };
  }
  if (/^(?:show me |tell me )?how (?:did |is |has )?(?:this|the|my) (?:review |share )?link (?:performed|perform|doing|done)$/i.test(command)) return { tool: 'link_listener_analytics' };
  if ((m = /^(?:prepare|package) (?:(?:this|the|my) project|(.+?)) for (?:an? )?(?:FL|F L) Studio collaborator$/i.exec(command))) {
    return { tool: 'prepare_fl_studio_package', project: m[1] };
  }
  if ((m = /^(?:show me|tell me|see) who downloaded (?:(?:this|the|my|current) project|(.+))$/i.exec(command))) {
    return { tool: 'download_activity', project: project(m[1]) };
  }
  if (/^(?:show me|tell me|see) who (?:listened to|played|opened) (?:this|the|my) (?:share )?link$/i.test(command)) return { tool: 'link_listener_analytics' };
  if (/^(?:find|show(?: me)?|list) (?:the )?projects (?:I worked on|I modified|I edited) this week$/i.test(command)) return { tool: 'list_recent_projects' };
  if (/\b(?:comment|note|section|version|stem|project)\b/i.test(command)) return { clarify: 'Give a specific command and target, or choose a project below.' };
  return null;
}

/**
 * The project a said name runs on, in this order, the first step that finds any project deciding:
 * 1. the matcher's own fold (foldProjectName, the companion's canonicalProjectName), so a name the matcher reads as
 *    listed, or as a duplicate, is the same name here: a quoted "χαοσ" finds a project ΧΑΟΣ;
 * 2. the same without one trailing dot ("Glass Harbor." at the end of a sentence);
 * 3. and 4. only when the fold finds no project at all, looseProjectName (no accents, ß as ss) on the name and then
 *    without the dot, so "cafe" finds a lone "Café".
 * Two or more projects at the deciding step are ambiguous: undefined, never a pick. So an exact name always wins over a
 * loose one ("Cafe" with Café and Cafe listed is Cafe) and two loose matches ("Café" and "Cafè" for "cafe") ask.
 * Mirrored in the companion's WaviStudioCapabilities.commandProjectId(named:).
 */
export function resolveAgentProject<T extends { id: string; project_name: string }>(name: string, projects: T[]): T | undefined {
  const { matches } = agentProjectMatches(name, projects);
  return matches.length === 1 ? matches[0] : undefined;
}

/**
 * Every project the deciding step of resolveAgentProject finds (empty when none does), and the name as that step read
 * it: without the trailing dot when the dotless step decided, so an answer never quotes a sentence's full stop
 * ("Cafè." is answered as “Cafè”).
 */
function agentProjectMatches<T extends { id: string; project_name: string }>(name: string, projects: T[]): { matches: T[]; said: string } {
  const dotless = name.endsWith('.') && !name.endsWith('..') ? name.slice(0, -1) : undefined;
  for (const fold of [foldProjectName, looseProjectName]) {
    for (const candidate of dotless === undefined ? [name] : [name, dotless]) {
      const said = fold(candidate);
      const matches = projects.filter(p => fold(p.project_name) === said);
      if (matches.length) return { matches, said: candidate };
    }
  }
  return { matches: [], said: name };
}

const SEND_SUBJECT_SUFFIX = / (?:mix|song|track|session)$/i;
/**
 * A send package's spoken subject resolved to a project: the name as said first (resolveAgentProject: exact fold, then
 * loose), and only if that matches no project at all, the name without one trailing "mix", "song", "track" or
 * "session" (again exact, then loose): "Glass Harbor mix" is Glass Harbor. Never "project", which is part of real
 * names ("Song Project"). Undefined for a subject that names no project, such as "dinner": the composer then asks
 * which project, and nothing is previewed or written. Mirrored in the companion.
 */
export function sendPackageProject<T extends { id: string; project_name: string }>(name: string, projects: T[]): T | undefined {
  // Only when the name as said matches no project at all; two projects with that name stay ambiguous.
  const { matches: said } = agentProjectMatches(name, projects);
  if (said.length) return said.length === 1 ? said[0] : undefined;
  const trailing = /[.]?$/.exec(name)?.[0] ?? '';
  const base = name.slice(0, name.length - trailing.length);
  return SEND_SUBJECT_SUFFIX.test(base) ? resolveAgentProject(base.replace(SEND_SUBJECT_SUFFIX, '') + trailing, projects) : undefined;
}

/**
 * Why a named intent found no single project, when the reason is that its name fits two or more: the answer from
 * ambiguousProjectNameAnswer. Undefined when the name fits none (or the intent names no project), so the caller keeps
 * its own not-found answer. A send package follows sendPackageProject: the name as said, then without the suffix.
 */
export function ambiguousProjectAnswer(intent: AgentIntent, projects: { id: string; project_name: string }[]): string | undefined {
  if (!intent.project) return undefined;
  let { matches, said } = agentProjectMatches(intent.project, projects);
  if (!matches.length && intent.tool === 'prepare_send_package') {
    const trailing = /[.]?$/.exec(intent.project)?.[0] ?? '';
    const base = intent.project.slice(0, intent.project.length - trailing.length);
    if (SEND_SUBJECT_SUFFIX.test(base)) ({ matches, said } = agentProjectMatches(base.replace(SEND_SUBJECT_SUFFIX, '') + trailing, projects));
  }
  return matches.length > 1 ? ambiguousProjectNameAnswer(said, matches.map(project => project.project_name)) : undefined;
}

export function resolveAgentProjectId(
  intent: AgentIntent,
  projects: { id: string; project_name: string }[],
  selected: string,
  noteProjectId: string | undefined,
  recentProjectId: string,
): string | undefined {
  const candidate = intent.project ? (intent.tool === 'prepare_send_package' ? sendPackageProject(intent.project, projects) : resolveAgentProject(intent.project, projects))?.id
    : intent.context === 'note' ? noteProjectId
      : selected || recentProjectId || (projects.length === 1 ? projects[0].id : '');
  return projects.some(project => project.id === candidate) ? candidate : undefined;
}

/** The first sentence of a receipt, so a workflow summary reads one line per step. */
const firstSentence = (text: string | undefined) => text?.split(/(?<=[.!?])\s+(?=[A-Z“"(])/u)[0];
const STATUS_WORDS: Record<string, string> = { pending: 'Not run', running: 'Running', verified: 'Done', awaiting_approval: 'Waiting for your approval',
  failed: 'Failed', unavailable: 'Not available', skipped: 'Skipped', cancelled: 'Cancelled' };

const EFFECT_LABELS = { read_only: 'Read-only', local_mutation: 'Writes on this Mac', externally_visible: 'Visible to others' } as const;

/** Plain-language rendering of a workflow run for the composer. Pure, so the wording is tested. */
export function presentWorkflow(run: WorkflowRun) {
  const done = run.steps.filter(step => step.status === 'verified').length;
  const awaiting = run.steps.find(step => step.status === 'awaiting_approval');
  const blocked = run.steps.find(step => step.required && (step.status === 'failed' || step.status === 'unavailable'));
  const approvals = run.steps.filter(step => step.approval === 'required').length;
  const headline = run.status === 'proposed'
    ? `${run.title}: ${run.steps.length} steps, ${approvals} need${approvals === 1 ? 's' : ''} your approval. Start?`
    : run.status === 'awaiting_approval' && awaiting ? `${run.title}: approve “${awaiting.title}”? ${awaiting.approvalSummary ?? ''}`.trim()
      : run.status === 'failed' && blocked ? `${run.title} stopped at “${blocked.title}”: ${blocked.reason ?? 'failed'}`
        : run.status === 'cancelled' ? `${run.title} cancelled. Nothing else ran.`
          : `${run.title}: ${done} of ${run.steps.length} steps verified.`;
  const stage = run.status === 'completed' ? 'Verified' as const
    : run.status === 'proposed' ? 'Proposed' as const
      : run.status === 'awaiting_approval' ? 'Awaiting approval' as const
        : run.status === 'cancelled' ? 'Cancelled' as const : run.status === 'running' ? 'Running' as const : 'Failed' as const;
  const labels: Record<string, string> = { start: 'Start', approve: 'Approve', skip: 'Skip this step', retry: 'Retry', cancel: 'Cancel workflow' };
  return {
    stage, headline,
    steps: run.steps.map(step => ({
      id: step.id, title: step.title, effect: EFFECT_LABELS[step.effect], status: step.status,
      detail: step.summary ?? step.reason ?? (step.status === 'awaiting_approval' ? step.approvalSummary : undefined),
    })),
    decisions: run.recovery.map(decision => ({ decision, label: labels[decision] })),
    /** One line per step's result, then the one approval still open, if any. */
    lines: [
      ...run.steps.filter(step => step.status !== 'awaiting_approval').map(step => {
        const result = firstSentence(step.summary ?? step.reason);
        return `${step.title}: ${STATUS_WORDS[step.status] ?? step.status}${result ? `. ${result}` : '.'}`;
      }),
      ...(awaiting ? [`Approve “${awaiting.title}”? ${awaiting.approvalSummary ?? ''}`.trim()] : []),
    ],
    /** The exact text the open approval would write, shown before anyone approves. */
    approvalDocument: awaiting?.approvalDocument,
    approvalToken: awaiting?.approvalToken,
    note: run.note,
  };
}
