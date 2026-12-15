import { parseActionProposal } from './brain/actionSchema';
import { typedCommentAction, type NavigateToCommentResult } from './reviewNotes';
import { typedSavedSkillAction, type SavedSkillResult } from './savedSkills';

export type StudioActionResult = NavigateToCommentResult | SavedSkillResult;
export type ExecuteStudioAction = (input: unknown) => Promise<StudioActionResult>;

export function typedStudioAction(text: string, projectId: string | null) {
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
  runSavedSkill: (input: unknown) => SavedSkillResult;
}): ExecuteStudioAction {
  return async input => {
    const proposal = parseActionProposal(input);
    if (!proposal.ok) return { status: 'denied', reason: 'Unsupported action.' };
    if (proposal.value.tool === 'run_saved_skill') return deps.runSavedSkill(proposal.value);
    return deps.navigateToComment(proposal.value);
  };
}
