import { parseActionProposal, type ActionProposalV1 } from './brain/actionSchema';

export const SKILL_KINDS = ['review_checklist', 'export_preset', 'feedback_labels'] as const;
export type SkillKind = typeof SKILL_KINDS[number];

export interface SavedSkill {
  id: string;
  name: string;
  kind: SkillKind;
  items: string[];
}

export function savedSkillsAccount(session: { getToken(): string | null; getOwner(): string | null }): string | null {
  if (!session.getToken()) return null;
  const owner = session.getOwner();
  return typeof owner === 'string' && /^acct_[a-f0-9]{20}$/.test(owner) ? owner : null;
}

export interface SkillPreview {
  projectId: string;
  projectName: string;
  skill: SavedSkill;
  inputSchema: { projectId: { type: 'string'; required: true } };
  permissions: ['read_project'];
  action: 'show_checklist' | 'show_export_preset' | 'show_feedback_labels';
}

export type SavedSkillResult =
  | { status: 'preview'; previewId: string; preview: SkillPreview }
  | { status: 'executed'; output: SkillPreview }
  | { status: 'denied' | 'not_found' | 'unavailable' | 'expired' | 'ambiguous'; reason: string };

const actions = {
  review_checklist: 'show_checklist',
  export_preset: 'show_export_preset',
  feedback_labels: 'show_feedback_labels',
} as const;
const fail = (status: 'denied' | 'not_found' | 'unavailable' | 'expired', reason: string): SavedSkillResult =>
  ({ status, reason });
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const boundedText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && !!value.trim() && value.length <= max;
const hasOnly = (value: Record<string, unknown>, keys: string[]) =>
  Object.keys(value).every(key => keys.includes(key));

function parseDraft(input: unknown): Omit<SavedSkill, 'id'> | null {
  if (!record(input) || !hasOnly(input, ['name', 'kind', 'items']) || !boundedText(input.name, 80) ||
      !SKILL_KINDS.includes(input.kind as SkillKind) || !Array.isArray(input.items) ||
      input.items.length < 1 || input.items.length > 12 || !input.items.every(item => boundedText(item, 160))) return null;
  return { name: input.name.trim(), kind: input.kind as SkillKind, items: input.items.map(item => item.trim()) };
}

export function typedSavedSkillAction(text: string, projectId: string | null): ActionProposalV1 | null {
  const preview = /^preview skill\s+(.+)$/i.exec(text.trim());
  if (preview) return {
    tool: 'run_saved_skill', version: 1, arguments: { skillName: preview[1], inputs: { projectId } },
  };
  const run = /^run skill\s+([0-9a-f-]+)$/i.exec(text.trim());
  return run ? { tool: 'run_saved_skill', version: 1, arguments: { previewId: run[1], inputs: { projectId } } } : null;
}

export function createSavedSkillsService(deps: {
  account(): string | null;
  generation(): number;
  load(account: string): SavedSkill[];
  save(account: string, skills: SavedSkill[]): void;
  projectName(id: string): string | null;
  uuid(): string;
  now(): number;
}) {
  const pending = new Map<string, { account: string; generation: number; expires: number; preview: SkillPreview }>();
  return {
    list(): SavedSkill[] {
      const account = deps.account();
      return account ? deps.load(account) : [];
    },
    create(input: unknown): { ok: true; skill: SavedSkill } | { ok: false; reason: string } {
      const account = deps.account();
      if (!account) return { ok: false, reason: 'Sign in to save a skill.' };
      const draft = parseDraft(input);
      if (!draft) return { ok: false, reason: 'Enter a name and 1–12 items (up to 160 characters each).' };
      const skills = deps.load(account);
      if (skills.length >= 50) return { ok: false, reason: 'The profile already has 50 saved skills.' };
      if (skills.some(skill => skill.name.toLowerCase() === draft.name.toLowerCase())) {
        return { ok: false, reason: 'Choose a different skill name.' };
      }
      const skill = { id: deps.uuid(), ...draft };
      deps.save(account, [...skills, skill]);
      return { ok: true, skill };
    },
    invalidate() { pending.clear(); },
    execute(input: unknown): SavedSkillResult {
      const proposal = parseActionProposal(input);
      const account = deps.account();
      if (!proposal.ok || !account || !['run_saved_skill', 'show_export_checklist'].includes(proposal.value.tool)) {
        return fail('denied', 'Sign in and provide a saved skill action.');
      }
      const exportChecklist = proposal.value.tool === 'show_export_checklist';
      let args = proposal.value.arguments;
      if (exportChecklist) {
        if (!hasOnly(args, ['projectId', 'previewId'])) return fail('denied', 'Provide a project ID and optional preview ID.');
        const { projectId, previewId } = args;
        args = { inputs: { projectId }, ...(previewId !== undefined ? { previewId } : {}) };
      }
      const inputs = args.inputs;
      if (!record(inputs) || !hasOnly(inputs, ['projectId']) || !boundedText(inputs.projectId, 128)) {
        return fail('denied', 'Select a Studio project.');
      }
      const projectId = inputs.projectId;
      const generation = deps.generation();
      if (args.previewId !== undefined) {
        if (!hasOnly(args, ['previewId', 'inputs']) || !boundedText(args.previewId, 128)) {
          return fail('denied', 'Run requires the preview ID and the same project.');
        }
        const entry = pending.get(args.previewId);
        if (!entry || entry.expires <= deps.now()) return fail('expired', 'Preview the skill again.');
        if (entry.account !== account || entry.generation !== generation || entry.preview.projectId !== projectId) {
          return fail('denied', 'This preview does not belong to the current session and project.');
        }
        if (exportChecklist && entry.preview.skill.kind !== 'export_preset') {
          return fail('denied', 'This preview is not for an export checklist.');
        }
        pending.delete(args.previewId);
        if (!deps.projectName(projectId)) return fail('not_found', 'The Studio project was not found.');
        return { status: 'executed', output: entry.preview };
      }
      if (!exportChecklist && (!hasOnly(args, ['skillId', 'skillName', 'inputs']) ||
          !(boundedText(args.skillId, 128) && args.skillName === undefined ||
            boundedText(args.skillName, 80) && args.skillId === undefined))) {
        return fail('denied', 'Provide exactly one saved skill ID or name.');
      }
      const projectName = deps.projectName(projectId);
      if (!projectName) return fail('not_found', 'The Studio project was not found.');
      const skills = deps.load(account);
      const presets = exportChecklist ? skills.filter(skill => skill.kind === 'export_preset') : [];
      if (presets.length > 1) return { status: 'ambiguous', reason: 'More than one export preset is saved. Preview a skill by name.' };
      const skill = exportChecklist ? presets[0] : skills.find(skill => skill.id === args.skillId ||
        typeof args.skillName === 'string' && skill.name.toLowerCase() === args.skillName.trim().toLowerCase());
      if (!skill) return fail('not_found', exportChecklist ? 'No export preset is saved in this account.' : 'No matching saved skill was found in this account.');
      const preview: SkillPreview = {
        projectId, projectName, skill, inputSchema: { projectId: { type: 'string', required: true } },
        permissions: ['read_project'], action: actions[skill.kind],
      };
      const previewId = deps.uuid();
      const now = deps.now();
      for (const [id, entry] of pending) if (entry.expires <= now) pending.delete(id);
      if (pending.size >= 64) pending.delete(pending.keys().next().value!);
      pending.set(previewId, { account, generation, expires: now + 120_000, preview });
      return { status: 'preview', previewId, preview };
    },
  };
}

export function formatSavedSkill(result: SavedSkillResult): string {
  if ('reason' in result) return result.reason;
  const view = result.status === 'preview' ? result.preview : result.output;
  const lines = [`${view.skill.name} for ${view.projectName}`, ...view.skill.items.map(item => `• ${item}`)];
  if (result.status === 'preview') {
    lines.unshift(`Preview: ${view.action} (permission: read_project)`);
    lines.push(`To run, type: Run skill ${result.previewId}`);
  }
  return lines.join('\n');
}
