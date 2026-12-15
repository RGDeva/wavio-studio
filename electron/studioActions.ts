import { parseActionProposal } from './brain/actionSchema';
import { typedCommentAction, type NavigateToCommentResult } from './reviewNotes';
import { typedSavedSkillAction, type SavedSkillResult } from './savedSkills';

export type StudioActionResult = NavigateToCommentResult | SavedSkillResult;
export type ExecuteStudioAction = (input: unknown) => Promise<StudioActionResult>;

export function typedStudioAction(text: string, projectId: string | null) {
  return typedSavedSkillAction(text, projectId) ?? typedCommentAction(text, projectId);
}

export async function executeTypedStudioAction(text: string, projectId: string | null, deps: {
  projectIds: () => string[];
  execute: ExecuteStudioAction;
}) {
  const action = typedStudioAction(text, projectId);
  if (!action) return null;
  if (action.tool === 'navigate_to_comment' && !projectId) {
    const ids = deps.projectIds();
    if (ids.length !== 1) {
      const result: NavigateToCommentResult = ids.length === 0
        ? { status: 'not_found', reason: 'No Studio project is available.' }
        : { status: 'ambiguous', reason: 'More than one Studio project is available. Select the project in Copilot and try again.' };
      return { tool: action.tool, result };
    }
    action.arguments.projectId = ids[0];
  }
  return { tool: action.tool, result: await deps.execute(action) };
}

export function createStudioActionExecutor(deps: {
  navigateToComment: (input: unknown) => Promise<NavigateToCommentResult>;
  runSavedSkill: (input: unknown) => SavedSkillResult;
}): ExecuteStudioAction {
  return async input => {
    const proposal = parseActionProposal(input);
    if (!proposal.ok) return { status: 'denied', reason: 'Unsupported action.' };
    if (proposal.value.tool === 'run_saved_skill') return deps.runSavedSkill(proposal.value);
    return deps.navigateToComment(proposal.value);
  };
}
