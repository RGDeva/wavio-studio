import { parseActionProposal } from './brain/actionSchema';
import { typedCommentAction, type NavigateToCommentResult } from './reviewNotes';
import { typedSavedSkillAction, type SavedSkillResult } from './savedSkills';

export type StudioActionResult = NavigateToCommentResult | SavedSkillResult;
export type ExecuteStudioAction = (input: unknown) => Promise<StudioActionResult>;

export function typedStudioAction(text: string, projectId: string | null) {
  return typedSavedSkillAction(text, projectId) ?? typedCommentAction(text, projectId);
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
