import { randomUUID } from 'node:crypto';

export type AgentCommand = 'find_latest_version' | 'find_stem' | 'create_private_link'
  | 'play_section' | 'diff_versions' | 'prepare_fl_studio_package' | 'link_listener_analytics';

export type AgentCommandResult =
  | { status: 'verified'; receipt: { tool: AgentCommand; projectId: string; summary: string; evidence: string[] } }
  | { status: 'preview'; approval: { token: string; summary: string } }
  | { status: 'denied' | 'unavailable' | 'not_found' | 'ambiguous' | 'expired'; reason: string };

export const unavailableCommands: Partial<Record<AgentCommand, string>> = {
  create_private_link: 'Studio cannot verify private access and a mix-and-stems-only manifest with the current Project Link contract.',
  play_section: 'Studio has no verified playback control or active player position. Opening a player is not playback.',
  link_listener_analytics: 'Studio has no authorized listener-identity source for Project Links.',
};

interface Version {
  id: string;
  label: string;
  created_at: string;
  file_size: number;
  checksum: string | null;
  version_type: string;
  confirmed: number;
}

interface CommandDependencies {
  session: () => string | null;
  project: (id: string) => { name: string; source: string } | null;
  versions: (id: string) => Version[];
  files: (id: string) => Array<{ id: string; file_name: string; role: string }>;
  package: (id: string) => Promise<{ root: string; assets: number } | null>;
  now?: () => number;
}

export function createAgentCommandExecutor(deps: CommandDependencies) {
  const approvals = new Map<string, { session: string; projectId: string; source: string; expires: number }>();
  const now = deps.now ?? Date.now;
  return async (tool: AgentCommand, args: Record<string, unknown>): Promise<AgentCommandResult> => {
    const session = deps.session();
    if (!session) return { status: 'denied', reason: 'Sign in to Wavi Studio first.' };
    const projectId = args.projectId as string;
    const project = deps.project(projectId);
    if (!project) return { status: 'not_found', reason: 'Project not found in this Studio library.' };
    const receipt = (summary: string, evidence: string[]): AgentCommandResult =>
      ({ status: 'verified', receipt: { tool, projectId, summary, evidence } });
    const unavailable = unavailableCommands[tool];
    if (unavailable) return { status: 'unavailable', reason: unavailable };
    if (tool === 'find_stem') {
      const words = (value: string) => value.toLowerCase().match(/[\p{L}\p{N}]+/gu)?.join(' ') ?? '';
      const role = words(args.role as string);
      const files = role ? deps.files(projectId).filter(file =>
        file.role === 'stem' && ` ${words(file.file_name.replace(/\.[^.]+$/, ''))} `.includes(` ${role} `)) : [];
      if (files.length > 1) return { status: 'ambiguous', reason: `Which stem? ${files.map(file => file.file_name).join(', ')}.` };
      if (!files.length) return { status: 'not_found', reason: 'No indexed stem matches that role.' };
      return receipt(`Found ${files[0].file_name} in ${project.name} (indexed stem).`, [files[0].id]);
    }
    if (tool === 'find_latest_version' || tool === 'diff_versions') {
      const versions = deps.versions(projectId).filter(version => version.confirmed && version.version_type === 'project');
      const [latest, previous] = versions;
      if (!latest || (tool === 'diff_versions' && !previous)) {
        return { status: 'not_found', reason: tool === 'diff_versions' ? 'Two confirmed project versions are required.' : 'No confirmed project version is indexed.' };
      }
      if (tool === 'find_latest_version') {
        return receipt(`Latest indexed version of ${project.name}: ${latest.label}, ${latest.created_at}.`, [latest.id]);
      }
      const content = previous.checksum && latest.checksum
        ? (previous.checksum === latest.checksum ? 'The project-file checksums match.' : 'The project-file checksums differ.')
        : 'One or both checksums are unavailable.';
      return receipt(`Indexed version comparison for ${project.name}: ${previous.label} (${previous.created_at}, ${previous.file_size} bytes) → ${latest.label} (${latest.created_at}, ${latest.file_size} bytes). ${content} Track/plugin edits are not available.`,
        [previous.id, latest.id]);
    }
    if (args.approvalToken === undefined) {
      for (const [token, approval] of approvals) {
        if (approval.expires <= now() || approval.session !== session) approvals.delete(token);
      }
      if (approvals.size >= 32) return { status: 'unavailable', reason: 'Too many pending approvals. Wait for an approval to expire.' };
      const token = randomUUID();
      approvals.set(token, { session, projectId, source: project.source, expires: now() + 120_000 });
      return { status: 'preview', approval: { token,
        summary: `Prepare a local portable package for ${project.name} for an FL Studio collaborator? Studio writes a separate folder; it does not share files or convert a project to .flp.` } };
    }
    const token = args.approvalToken as string;
    const approval = approvals.get(token);
    if (!approval || approval.expires <= now()) return { status: 'expired', reason: 'Approval expired or was already used. Request a new preview.' };
    if (approval.session !== session || approval.projectId !== projectId || approval.source !== project.source) {
      return { status: 'denied', reason: 'The approval does not match this session and project.' };
    }
    approvals.delete(token);
    const result = await deps.package(projectId);
    if (deps.session() !== session) return { status: 'denied', reason: 'The Studio session changed.' };
    return result && result.assets > 0
      ? receipt(`Verified local FL Studio handoff: ${result.assets} assets in ${result.root}. Nothing was shared.`, [result.root])
      : { status: 'unavailable', reason: 'Studio could not verify a handoff with assets. A partial folder may exist.' };
  };
}
