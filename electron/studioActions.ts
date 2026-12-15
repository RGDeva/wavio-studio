import { parseActionProposal, type ActionProposalV1 } from './brain/actionSchema';
import { typedCommentAction, type NavigateToCommentResult, type PlayLatestMixResult } from './reviewNotes';
import { typedSavedSkillAction, type SavedSkillResult } from './savedSkills';

export type StudioActionResult = NavigateToCommentResult | PlayLatestMixResult | SavedSkillResult;
export type ExecuteStudioAction = (input: unknown) => Promise<StudioActionResult>;

export function typedStudioAction(text: string, projectId: string | null): ActionProposalV1 | null {
  const command = text.trim();
  if (/^(?:please\s+)?play (?:the |my )?(?:latest|newest|most recent)(?: published)? mix[.!?]*$/iu.test(command)) {
    return { version: 1, tool: 'play_latest_mix', arguments: { projectId } };
  }
  if (/^(?:please\s+)?(?:show(?: me)?|preview) (?:my |the )?export checklist[.!?]*$/iu.test(command)) {
    return { version: 1, tool: 'show_export_checklist', arguments: { projectId } };
  }
  return typedSavedSkillAction(text, projectId) ?? typedCommentAction(text, projectId);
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

export function createStudioActionExecutor(deps: {
  navigateToComment: (input: unknown) => Promise<NavigateToCommentResult>;
  playLatestMix: (input: unknown) => Promise<PlayLatestMixResult>;
  runSavedSkill: (input: unknown) => SavedSkillResult;
}): ExecuteStudioAction {
  return async input => {
    const proposal = parseActionProposal(input);
    if (!proposal.ok) return { status: 'denied', reason: 'Unsupported action.' };
    switch (proposal.value.tool) {
      case 'run_saved_skill':
      case 'show_export_checklist':
        return deps.runSavedSkill(proposal.value);
      case 'play_latest_mix':
        return deps.playLatestMix(proposal.value);
      case 'navigate_to_comment':
        return deps.navigateToComment(proposal.value);
      default:
        return { status: 'denied', reason: 'Unsupported action.' };
    }
  };
}
