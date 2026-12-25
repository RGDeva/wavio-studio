import { parseActionProposal, type ActionProposalV1 } from './brain/actionSchema';
import { typedCommentAction, type NavigateToCommentResult, type PlayLatestMixResult } from './reviewNotes';
import { typedSavedSkillAction, type SavedSkillResult } from './savedSkills';
import type { AgentCommand, AgentCommandResult } from './agentCommands';
import { WORKFLOW_TOOLS, type WorkflowResult } from './workflows/workflows';
import { DISMISSED_MAX, DISMISSED_PATTERN, HINT_ID_PATTERN } from './insights/hintDismissals';

export type StudioActionResult = NavigateToCommentResult | PlayLatestMixResult | SavedSkillResult | AgentCommandResult | WorkflowResult;
export type ExecuteStudioAction = (input: unknown) => Promise<StudioActionResult>;

type ArgumentSchema =
  | { type: 'string'; maxLength: number; pattern: string }
  | { type: 'object'; properties: Record<string, ArgumentSchema>; required: string[]; additionalProperties: false }
  | { oneOf: ArgumentSchema[] };

const text = (maxLength: number): ArgumentSchema => ({ type: 'string', maxLength, pattern: '\\S' });
const object = (properties: Record<string, ArgumentSchema>, required = Object.keys(properties)): ArgumentSchema =>
  ({ type: 'object', properties, required, additionalProperties: false });
const hasOwn = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);

function matchesArguments(schema: ArgumentSchema, value: unknown): boolean {
  if ('oneOf' in schema) return schema.oneOf.filter(option => matchesArguments(option, value)).length === 1;
  if (schema.type === 'string') {
    return typeof value === 'string' && value.length <= schema.maxLength && new RegExp(schema.pattern).test(value);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const fields = value as Record<string, unknown>;
  return schema.required.every(key => hasOwn(fields, key)) && Object.keys(fields).every(key =>
    hasOwn(schema.properties, key) && matchesArguments(schema.properties[key], fields[key]));
}

interface ActionHandlers {
  navigateToComment: (input: unknown, requireUniqueAuthor?: boolean) => Promise<NavigateToCommentResult>;
  playSection?: (projectId: string, position: string, versionId?: string) => Promise<PlayLatestMixResult>;
  playLatestMix: (input: unknown) => Promise<PlayLatestMixResult>;
  runSavedSkill: (input: unknown) => SavedSkillResult;
  agentCommand?: (tool: AgentCommand, args: Record<string, unknown>) => Promise<AgentCommandResult>;
  pinnedReviewVersion?: (projectId: string) => string | undefined;
  runWorkflow?: (args: Record<string, unknown>) => Promise<WorkflowResult>;
}

type ActionDefinition = {
  handler: Exclude<keyof ActionHandlers, 'agentCommand' | 'playSection' | 'pinnedReviewVersion' | 'runWorkflow'>;
  argumentSchema: ArgumentSchema;
  permissions: string[];
  resultStatuses: Array<StudioActionResult['status']>;
};

const projectId = text(128);
const inputs = object({ projectId });
const reviewStatuses = ['opened_player', 'ambiguous', 'not_found', 'denied', 'unavailable'] as const;
const skillStatuses = ['preview', 'executed', 'not_found', 'denied', 'expired'] as const;

const studioActions: Readonly<Record<string, ActionDefinition>> = {
  navigate_to_comment: {
    handler: 'navigateToComment',
    argumentSchema: { oneOf: [object({ projectId, query: text(500) }), object({ projectId, commentId: text(128) }), object({ projectId, author: text(128) })] },
    permissions: ['read_project', 'read_review_notes', 'open_player'],
    resultStatuses: [...reviewStatuses],
  },
  play_latest_mix: {
    handler: 'playLatestMix',
    argumentSchema: object({ projectId }),
    permissions: ['read_project', 'open_player'],
    resultStatuses: [...reviewStatuses],
  },
  run_saved_skill: {
    handler: 'runSavedSkill',
    argumentSchema: { oneOf: [
      object({ inputs, skillId: text(128) }),
      object({ inputs, skillName: text(80) }),
      object({ inputs, previewId: text(128) }),
    ] },
    permissions: ['read_project'],
    resultStatuses: [...skillStatuses],
  },
  show_export_checklist: {
    handler: 'runSavedSkill',
    argumentSchema: object({ projectId, previewId: text(128) }, ['projectId']),
    permissions: ['read_project'],
    resultStatuses: [...skillStatuses, 'ambiguous'],
  },
};

const agentCommandSchemas: Record<AgentCommand, ArgumentSchema> = {
  find_latest_version: object({ projectId }),
  find_stem: object({ projectId, role: text(128) }),
  find_room_contribution: object({ projectId, author: text(128), track: text(120) }),
  project_summary: object({ projectId }),
  missing_dependencies: object({ projectId }),
  cross_daw_blockers: object({ projectId, targetDaw: text(32) }, ['projectId']),
  collaborator_activity: object({ projectId, author: text(128) }),
  create_private_link: { oneOf: [
    object({ projectId, allowDownload: text(5), allowStream: text(5), allowComment: text(5), expiresAt: text(40) }, ['projectId']),
    object({ projectId, approvalToken: text(128) }),
  ] },
  play_section: { oneOf: [
    object({ projectId }), object({ projectId, commentId: text(128) }),
    object({ projectId, author: text(128), commentId: text(128) }, ['projectId', 'author']),
    object({ projectId, position: text(32), versionId: text(128) }, ['projectId', 'position']),
  ] },
  diff_versions: { oneOf: [object({ projectId }), object({ projectId, firstVersionId: text(128), secondVersionId: text(128) }),
    object({ projectId, since: text(40) })] },
  prepare_fl_studio_package: object({ projectId, approvalToken: text(128) }, ['projectId']),
  link_listener_analytics: object({ projectId, linkId: text(128) }, ['projectId']),
  list_stems: object({ projectId, role: text(128) }),
  open_in_ableton: object({ projectId }),
  list_unresolved_comments: object({ projectId }),
  list_recent_projects: object({}),
  download_activity: object({ projectId, linkId: text(128) }, ['projectId']),
  find_samples: object({ projectId, role: text(40), limit: { type: 'string', maxLength: 2, pattern: '^[1-9][0-9]?$' } }, ['projectId']),
  export_plugin_recipe: { oneOf: [object({ projectId, track: text(120) }), object({ projectId, approvalToken: text(128) })] },
  check_plugin_recipe: { oneOf: [
    object({ projectId, path: text(1024), targetDaw: text(32) }),
    object({ projectId, track: text(120), targetDaw: text(32) }),
  ] },
  check_mix: object({ projectId, file: text(1024), target: text(40) }, ['projectId']),
  compare_mix_to_reference: object({ projectId, reference: text(1024), file: text(1024) }, ['projectId', 'reference']),
  review_takes: object({ projectId, source: text(80), since: text(40) }, ['projectId']),
  compare_mix_versions: object({ projectId, from: text(200), to: text(200) }, ['projectId']),
  check_delivery: object({ projectId, file: text(1024), preset: text(40) }, ['projectId']),
  check_stems: object({ projectId, folder: text(1024) }, ['projectId']),
  preview_session_report: object({ projectId, since: text(40), reader: text(40) }, ['projectId']),
  write_session_report: object({ projectId, approvalToken: text(128) }),
  recent_insights: object({ projectId, limit: { type: 'string', maxLength: 2, pattern: '^[1-9][0-9]?$' } }, ['projectId']),
  next_fixes: object({ projectId }),
  note_followup: object({ projectId, author: text(128) }, ['projectId']),
  draft_note_reply: object({ projectId, author: text(128) }, ['projectId']),
  send_readiness: object({ projectId, author: text(128), version: { type: 'string', maxLength: 3, pattern: '^[0-9]{1,3}$' } }, ['projectId']),
  prepare_send_package: { oneOf: [
    object({ projectId, author: text(128), version: { type: 'string', maxLength: 3, pattern: '^[0-9]{1,3}$' } }, ['projectId']),
    object({ projectId, approvalToken: text(128) }),
  ] },
  project_changes: object({ projectId, version: { type: 'string', maxLength: 3, pattern: '^[0-9]{1,3}$' } }, ['projectId']),
  // dismissed: the companion's dismissed hint ids, comma separated, at most 20 (insights/hintDismissals.ts).
  current_hint: object({ projectId, dismissed: { type: 'string', maxLength: DISMISSED_MAX * 22 - 1, pattern: DISMISSED_PATTERN } }, ['projectId']),
  // One id current_hint issued (insights/dismissHint.ts). Nothing else: no text, path or command reaches the window.
  dismiss_hint: object({ projectId, hintId: { type: 'string', maxLength: 21, pattern: HINT_ID_PATTERN } }),
};

function agentToolEntry(tool: string, argumentSchema: ArgumentSchema, abletonConnected: boolean) {
  const permissions = tool === 'prepare_fl_studio_package' ? ['write_package']
    : tool === 'create_private_link' ? ['publish_scoped_version', 'create_project_link']
    : tool === 'link_listener_analytics' || tool === 'download_activity' ? ['read_link_analytics']
    : tool === 'find_room_contribution' ? ['read_room_contribution', 'cache_verified_audio']
    : tool === 'missing_dependencies' ? ['read_project_file', 'read_installed_plugin_names']
    : tool === 'project_summary' ? ['read_project_file', 'read_installed_plugin_names', 'read_review_notes']
    : tool === 'cross_daw_blockers' ? ['read_project_file']
    : tool === 'collaborator_activity' ? ['read_review_notes']
    : tool === 'find_samples' ? ['read_project_file', 'read_sample_library']
    : tool === 'export_plugin_recipe' ? ['read_project_file', 'write_project_folder']
    : tool === 'check_plugin_recipe' ? ['read_project_file', 'read_recipe_file', 'read_installed_plugin_names']
    : tool === 'check_mix' ? ['read_indexed_audio']
    : tool === 'compare_mix_to_reference' ? ['read_indexed_audio', 'read_sample_library']
    : tool === 'review_takes' ? ['read_indexed_audio']
    : tool === 'compare_mix_versions' ? ['read_indexed_audio']
    : tool === 'check_delivery' ? ['read_indexed_audio']
    : tool === 'check_stems' ? ['read_indexed_audio']
    : tool === 'preview_session_report' ? ['read_project_file', 'read_installed_plugin_names', 'read_indexed_audio']
    : tool === 'write_session_report' ? ['write_project_folder']
    // Studio's own in-memory log of what it already measured; no file, network or audio read.
    : tool === 'recent_insights' ? ['read_studio_insights']
    // The same insight log, plus the published review notes read collaborator_activity uses. Measures nothing.
    : tool === 'next_fixes' ? ['read_studio_insights', 'read_review_notes']
    // The published review notes, Studio's own publish records, and the two renders it measures.
    : tool === 'note_followup' ? ['read_review_notes', 'read_studio_insights', 'read_indexed_audio']
    // note_followup's reads, worded as a reply. Nothing is written or sent, so no write permission.
    : tool === 'draft_note_reply' ? ['read_review_notes', 'read_studio_insights', 'read_indexed_audio']
    // The newest render's levels, the open notes, the last save Studio read and its publish records. Sends nothing.
    : tool === 'send_readiness' ? ['read_review_notes', 'read_studio_insights', 'read_indexed_audio']
    // send_readiness's reads and the reply draft's, then, only after approval, a copy and two text files in Wavi Outbox.
    : tool === 'prepare_send_package' ? ['read_review_notes', 'read_studio_insights', 'read_indexed_audio', 'write_project_folder']
    // The published versions and notes, Studio's publish record, the index's modified times and the two renders it measures.
    : tool === 'project_changes' ? ['read_review_notes', 'read_studio_insights', 'read_indexed_audio']
    // The hint the desktop composer would show, from what Studio's background checks already found. Measures nothing.
    : tool === 'current_hint' ? ['read_studio_insights']
    // Which hints Studio shows (kept on this computer across restarts): the composer's own dismiss. No network or audio.
    : tool === 'dismiss_hint' ? ['dismiss_studio_hint']
    : tool === 'open_in_ableton' ? ['open_daw'] : tool === 'play_section' ? ['open_player'] : [];
  return { tool, argumentSchema, available: true,
    permissions: ['read_project', ...(['find_latest_version', 'find_stem', 'diff_versions'].includes(tool) ? [] : permissions),
      ...(tool === 'play_section' && abletonConnected ? ['seek_daw'] : [])],
    resultStatuses: ['denied', 'not_found', 'unavailable', 'ambiguous',
      ...(tool === 'play_section' ? ['opened_player']
        : tool === 'list_unresolved_comments' || tool === 'download_activity' ? ['unsupported'] : ['verified']),
      ...(tool === 'open_in_ableton' || tool === 'export_plugin_recipe' ? ['failed', 'unsupported'] : []),
      ...(tool === 'write_session_report' ? ['failed', 'expired'] : []),
      ...(tool === 'prepare_send_package' ? ['failed', 'preview', 'expired'] : []),
      ...(['check_plugin_recipe', 'check_mix', 'compare_mix_to_reference', 'review_takes', 'compare_mix_versions', 'check_delivery', 'check_stems'].includes(tool) ? ['unsupported'] : []),
      ...(tool === 'play_section' && abletonConnected ? ['seek_verified'] : []),
      ...(['prepare_fl_studio_package', 'create_private_link', 'export_plugin_recipe'].includes(tool) ? ['preview', 'expired'] : []),
      ...(tool === 'preview_session_report' ? ['preview'] : [])] };
}

/** Start a workflow, or answer the decision its last state offered (start, approve with the step's token, skip, retry, cancel). */
const workflowSchema: ArgumentSchema = { oneOf: [
  object({ projectId, workflow: text(40), targetDaw: text(32), author: text(128), reader: text(40) }, ['projectId', 'workflow']),
  object({ projectId, runId: text(64), decision: text(10), approvalToken: text(128) }, ['projectId', 'runId', 'decision']),
] };

/** Same argument checks the desktop action executor applies, for callers that dispatch a typed command themselves (Studio Remote). */
export function validAgentCommandArguments(tool: AgentCommand, args: Record<string, unknown>): boolean {
  return hasOwn(agentCommandSchemas, tool) && matchesArguments(agentCommandSchemas[tool], args);
}

export function validWorkflowArguments(args: Record<string, unknown>): boolean {
  return matchesArguments(workflowSchema, args);
}

export function studioCapabilities(projects: ReadonlyArray<{ id: string; name: string }>, abletonConnected = false, selectedProjectId: string | null = null) {
  return {
    version: 1,
    tools: [
      ...Object.entries(studioActions).map(([tool, { argumentSchema, permissions, resultStatuses }]) =>
        abletonConnected && tool === 'navigate_to_comment'
          ? { tool, argumentSchema, permissions: [...permissions, 'seek_daw'], resultStatuses: [...resultStatuses, 'seek_verified'] }
          : { tool, argumentSchema, permissions, resultStatuses }),
      ...Object.entries(agentCommandSchemas).map(([tool, argumentSchema]) => agentToolEntry(tool, argumentSchema, abletonConnected)),
      {
        tool: 'run_workflow', argumentSchema: workflowSchema, available: true,
        // A workflow can do no more than its steps: the union of their permissions. Approval-bound steps still preview first.
        permissions: [...new Set([...WORKFLOW_TOOLS].flatMap(tool => agentToolEntry(tool, agentCommandSchemas[tool], false).permissions))],
        resultStatuses: ['workflow', 'denied', 'not_found', 'expired', 'unavailable'],
      },
    ],
    host: {
      dawSeek: abletonConnected
        ? { available: true, target: 'ableton' }
        : { available: false, reason: 'The Ableton Live Remote Script is not connected.' },
      player: 'wavi_project_link',
      selectedProjectId: projects.some(project => project.id === selectedProjectId) ? selectedProjectId : null,
      projects: projects.map(({ id, name }) => ({ id, name })),
    },
  };
}

export function typedRoomContribution(text: string, projectId: string | null): ActionProposalV1 | null {
  const match = /^(?:please\s+)?find (?:the )?(harmony) (.+?) (?:sent|returned|sent back)[.!?]*$/iu.exec(text.trim());
  return match ? { version: 1, tool: 'find_room_contribution', arguments: { projectId, track: match[1], author: match[2] } } : null;
}

export function typedStudioAction(text: string, projectId: string | null): ActionProposalV1 | null {
  const command = text.trim();
  if (/^(?:please\s+)?play (?:the |my )?(?:latest|newest|most recent)(?: published)? mix[.!?]*$/iu.test(command)) {
    return { version: 1, tool: 'play_latest_mix', arguments: { projectId } };
  }
  if (/^(?:please\s+)?(?:show(?: me)?|preview) (?:my |the )?export checklist[.!?]*$/iu.test(command)) {
    return { version: 1, tool: 'show_export_checklist', arguments: { projectId } };
  }
  return typedRoomContribution(text, projectId) ?? typedSavedSkillAction(text, projectId) ?? typedCommentAction(text, projectId);
}

export async function executeTypedStudioAction(text: string, projectId: string | null, deps: {
  projects: () => Array<{ id: string; name: string }>;
  execute: ExecuteStudioAction;
}) {
  let action = typedStudioAction(text, projectId);
  if (!action) return null;
  if (!projectId) {
    const projects = deps.projects();
    if (projects.length !== 1) {
      const result: NavigateToCommentResult = projects.length === 0
        ? { status: 'not_found', reason: 'No Studio project is available.' }
        : { status: 'ambiguous', reason: `More than one Studio project is available: ${projects.map(project => project.name).join(', ')}. Select one on the Studio Copilot page and try again.` };
      return { tool: action.tool, result };
    }
    action = typedStudioAction(text, projects[0].id) ?? action;
  }
  return { tool: action.tool, result: await deps.execute(action) };
}

export function createStudioActionExecutor(deps: ActionHandlers): ExecuteStudioAction {
  return async input => {
    const proposal = parseActionProposal(input);
    if (!proposal.ok) return { status: 'denied', reason: 'Unsupported action.' };
    const { tool, arguments: args } = proposal.value;
    if (hasOwn(agentCommandSchemas, tool)) {
      const command = tool as AgentCommand;
      if (!matchesArguments(agentCommandSchemas[command], args)) return { status: 'denied', reason: 'Invalid action arguments.' };
      if (command === 'play_section') {
        if (typeof args.author === 'string') {
          return deps.navigateToComment({ version: 1, tool: 'navigate_to_comment', arguments: {
            projectId: args.projectId, author: args.author,
            ...(typeof args.commentId === 'string' ? { commentId: args.commentId } : {}),
          } }, true);
        }
        if (typeof args.commentId === 'string') {
          return deps.navigateToComment({ version: 1, tool: 'navigate_to_comment', arguments: { projectId: args.projectId, commentId: args.commentId } });
        }
        if (typeof args.position === 'string' && deps.playSection) {
          return deps.playSection(args.projectId as string, args.position, args.versionId as string | undefined);
        }
        return { status: 'unavailable', reason: 'No section context. Open a review note first or specify a timestamp.' };
      }
      return deps.agentCommand ? deps.agentCommand(command, args) : { status: 'unavailable', reason: 'Studio command engine is unavailable.' };
    }
    if (tool === 'run_workflow') {
      if (!matchesArguments(workflowSchema, args)) return { status: 'denied', reason: 'Invalid action arguments.' };
      return deps.runWorkflow ? deps.runWorkflow(args) : { status: 'unavailable', reason: 'Studio workflows are unavailable.' };
    }
    if (!hasOwn(studioActions, tool)) return { status: 'denied', reason: 'Unsupported action.' };
    const definition = studioActions[tool];
    if (!matchesArguments(definition.argumentSchema, args)) {
      return { status: 'denied', reason: 'Invalid action arguments.' };
    }
    const handler = deps[definition.handler];
    if (tool === 'navigate_to_comment') {
      const versionId = deps.pinnedReviewVersion?.(args.projectId as string);
      if (versionId) return deps.navigateToComment({ ...proposal.value, arguments: { ...args, versionId } });
    }
    return handler(proposal.value);
  };
}
