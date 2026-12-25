/**
 * Phone to desktop hand-off: requests a paired phone made that only the computer may carry out.
 *
 * Studio Remote refuses anything that writes or shares with `requires_desktop`, because the
 * approval has to happen here. Before this module the request was simply lost. Now Studio keeps
 * a short "Waiting on your computer" list, and the composer offers each item. Choosing one only
 * builds the normal desktop action for its preview (create_private_link without a token,
 * preview_session_report for a session note, a workflow proposal), so the producer sees the same
 * preview and approves with the same single-use token as if they had typed it. Nothing here runs
 * a tool, holds a token or writes anything.
 *
 * In memory only: never written to disk and never sent anywhere. At most 10 items, newest first,
 * each kept 24 hours. Cleared on sign out and account switch next to insightLog.reset(), so one
 * account never sees what another account's phone asked for.
 *
 * Only the receiver adds items (the renderer gets list, take and dismiss). Arguments are checked
 * against the desktop schemas when an item is added and again when it is taken, so an item that
 * no longer fits (project removed, schema changed) is dropped instead of half-run.
 */
import { randomUUID } from 'node:crypto';
import type { AgentCommand } from './agentCommands';
import type { ActionProposalV1 } from './brain/actionSchema';
import { validAgentCommandArguments, validWorkflowArguments } from './studioActions';
import { planWorkflow, WORKFLOWS, type WorkflowId } from './workflows/workflows';

export const MAX_HANDOFF_ITEMS = 10;
export const HANDOFF_TTL_MS = 24 * 60 * 60_000;
/** The line the phone receipt carries when its request was saved here. */
export const HANDOFF_PHONE_MESSAGE = 'Saved for your computer: open Wavi Studio to review and approve.';

/**
 * Desktop-only tools a phone request can wait for, mapped to the tool whose desktop answer is the
 * preview. Only tools whose desktop path previews before it writes are listed: opening the DAW,
 * playing a section or fetching a Room contribution act at once on the desktop, so choosing a
 * queued one would act without a preview. Those stay plain `requires_desktop`.
 */
export const HANDOFF_PREVIEW_TOOLS: Readonly<Partial<Record<AgentCommand, AgentCommand>>> = {
  create_private_link: 'create_private_link',
  prepare_fl_studio_package: 'prepare_fl_studio_package',
  export_plugin_recipe: 'export_plugin_recipe',
  // The write only exists behind a token; its desktop preview is the report preview.
  write_session_report: 'preview_session_report',
  // Without a token its desktop answer is the preview listing the folder and files; nothing is written yet.
  prepare_send_package: 'prepare_send_package',
};

const TOOL_LABELS: Readonly<Partial<Record<AgentCommand, (fields: Record<string, string>) => string>>> = {
  create_private_link: () => 'Create a private review link',
  prepare_fl_studio_package: () => 'Build the FL Studio hand-off package',
  export_plugin_recipe: fields => fields.track ? `Save the ${fields.track} plugin chain recipe` : 'Save a plugin chain recipe',
  write_session_report: fields => fields.reader ? `Save a session note for your ${fields.reader}` : 'Save a session note',
  prepare_send_package: fields => fields.author ? `Prepare the send package for ${fields.author}` : 'Prepare a send package',
};

const hasOwn = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);
// Same hidden or control characters the receiver refuses in typed text.
const HIDDEN_OR_CONTROL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/;
const plain = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.trim() !== '' && value.length <= max && !HIDDEN_OR_CONTROL.test(value);

export type HandoffRequest =
  | { kind: 'tool'; tool: string; fields: Record<string, unknown>; projectId: string; deviceName?: unknown }
  | { kind: 'workflow'; workflow: string; options: Record<string, unknown>; projectId: string; deviceName?: unknown };

/** What the renderer sees. No arguments beyond the label, and never a token. */
export interface HandoffItem {
  id: string;
  kind: 'tool' | 'workflow';
  /** The phone's tool, or the workflow id. */
  name: string;
  label: string;
  projectId: string;
  projectName: string | null;
  deviceName: string;
  receivedAt: string;
}

export type HandoffTake =
  | { status: 'ready'; item: HandoffItem; action: ActionProposalV1 }
  | { status: 'not_found' | 'denied'; reason: string };

interface Stored {
  item: HandoffItem;
  key: string;
  at: number;
  /** The validated arguments, already in their desktop preview form. */
  action: ActionProposalV1;
}

/** Stable text for dedupe: same tool or workflow, same arguments, same project. */
const canonical = (value: Record<string, unknown>) =>
  JSON.stringify(Object.keys(value).sort().map(key => [key, value[key]]));

/**
 * The desktop preview action for a request, or why it cannot wait. Shared by add and take so the
 * check is the same both times. `fields` and `options` must be strings only: the phone's request
 * arrives as JSON, and the desktop schemas take strings.
 */
export function previewActionFor(request: HandoffRequest): { action: ActionProposalV1; label: string; name: string } | { reason: string } {
  if (typeof request.projectId !== 'string' || !request.projectId || request.projectId.length > 128) return { reason: 'No local project.' };
  if (request.kind === 'tool') {
    const { tool, fields } = request;
    if (typeof tool !== 'string' || !hasOwn(HANDOFF_PREVIEW_TOOLS, tool)) return { reason: 'This request cannot wait for the computer.' };
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return { reason: 'Invalid arguments.' };
    // A phone never carries an approval, and the project comes from the pairing's cloud id, not from fields.
    if (hasOwn(fields, 'approvalToken') || hasOwn(fields, 'projectId')) return { reason: 'Invalid arguments.' };
    if (!Object.values(fields).every(value => plain(value, 1024))) return { reason: 'Invalid arguments.' };
    const previewTool = HANDOFF_PREVIEW_TOOLS[tool as AgentCommand]!;
    const args = { projectId: request.projectId, ...(fields as Record<string, string>) };
    if (!validAgentCommandArguments(previewTool, args)) return { reason: 'Invalid arguments.' };
    return { name: tool, label: TOOL_LABELS[tool as AgentCommand]!(fields as Record<string, string>),
      action: { version: 1, tool: previewTool, arguments: args } };
  }
  const { workflow, options } = request;
  if (typeof workflow !== 'string' || !hasOwn(WORKFLOWS, workflow)) return { reason: 'Unknown workflow.' };
  if (!options || typeof options !== 'object' || Array.isArray(options)) return { reason: 'Invalid arguments.' };
  const allowed = ['targetDaw', 'author', 'reader'];
  if (!Object.entries(options).every(([key, value]) => allowed.includes(key) && plain(value, 128))) return { reason: 'Invalid arguments.' };
  // No runId, decision or token: this can only ever start a fresh proposal on the desktop.
  const args = { projectId: request.projectId, workflow, ...(options as Record<string, string>) };
  if (!validWorkflowArguments(args)) return { reason: 'Invalid arguments.' };
  const plan = planWorkflow(args);
  if (plan.status !== 'planned') return { reason: plan.reason };
  // Only a workflow with a step that writes or shares needs the computer for its own sake.
  if (!plan.steps.some(step => step.approval === 'required')) return { reason: 'This workflow does not need approval on the computer.' };
  return { name: workflow, label: WORKFLOWS[workflow as WorkflowId].title, action: { version: 1, tool: 'run_workflow', arguments: args } };
}

export interface PhoneHandoff {
  /** For the receiver only. Returns the stored item, or null when the request cannot wait. */
  add: (request: HandoffRequest) => HandoffItem | null;
  /** Newest first, expired items dropped. */
  list: () => HandoffItem[];
  /** Removes the item and returns its desktop preview action, re-validated now. Never runs anything. */
  take: (id: unknown) => HandoffTake;
  dismiss: (id: unknown) => boolean;
  /** Forgets everything, for sign out and account switch. */
  reset: () => void;
}

export function createPhoneHandoff(options: {
  /** The local project as it is now, or null when it is no longer indexed. */
  project: (id: string) => { name: string | null } | null;
  now?: () => number;
  newId?: () => string;
  /** Told whenever the list changes, so the window can refresh. Carries nothing. */
  onChange?: () => void;
}): PhoneHandoff {
  const now = options.now ?? Date.now;
  const newId = options.newId ?? randomUUID;
  let items: Stored[] = [];
  const changed = () => { try { options.onChange?.(); } catch { /* window closing */ } };
  const prune = () => {
    const before = items.length;
    const cutoff = now() - HANDOFF_TTL_MS;
    items = items.filter(stored => stored.at > cutoff);
    return items.length !== before;
  };
  return {
    add(request) {
      prune();
      const project = typeof request.projectId === 'string' ? options.project(request.projectId) : null;
      if (!project) return null;
      const preview = previewActionFor(request);
      if ('reason' in preview) return null;
      const key = `${request.kind}:${preview.name}:${request.projectId}:${canonical(preview.action.arguments)}`;
      const at = now();
      const item: HandoffItem = {
        id: newId(), kind: request.kind, name: preview.name, label: preview.label,
        projectId: request.projectId, projectName: project.name ?? null,
        deviceName: plain(request.deviceName, 80) ? request.deviceName.trim() : 'your phone',
        receivedAt: new Date(at).toISOString(),
      };
      // The same ask again moves to the top with the newer time instead of filling the list.
      items = [{ item, key, at, action: preview.action }, ...items.filter(stored => stored.key !== key)].slice(0, MAX_HANDOFF_ITEMS);
      changed();
      return { ...item };
    },
    list() {
      if (prune()) changed();
      return items.map(stored => ({ ...stored.item }));
    },
    take(id) {
      if (prune()) changed();
      const stored = typeof id === 'string' ? items.find(entry => entry.item.id === id) : undefined;
      if (!stored) return { status: 'not_found', reason: 'That request is no longer waiting. It may have expired.' };
      items = items.filter(entry => entry !== stored);
      changed();
      // Checked again now: the project may be gone or the schema may have changed since the phone asked.
      const { item, action } = stored;
      if (!options.project(item.projectId)) return { status: 'denied', reason: 'That project is no longer in this Studio library, so nothing was prepared.' };
      const { projectId: _project, workflow: _workflow, ...rest } = action.arguments as Record<string, unknown>;
      const again = item.kind === 'tool'
        ? previewActionFor({ kind: 'tool', tool: item.name, fields: rest, projectId: item.projectId })
        : previewActionFor({ kind: 'workflow', workflow: item.name, options: rest, projectId: item.projectId });
      if ('reason' in again) return { status: 'denied', reason: 'That request no longer passes Studio’s checks, so nothing was prepared.' };
      return { status: 'ready', item: { ...item }, action: again.action };
    },
    dismiss(id) {
      const before = items.length;
      items = items.filter(entry => entry.item.id !== id);
      if (items.length === before) return false;
      changed();
      return true;
    },
    reset() {
      const had = items.length > 0;
      items = [];
      if (had) changed();
    },
  };
}
