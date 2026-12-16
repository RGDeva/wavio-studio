import type { StudioActionResult } from '../../electron/studioActions';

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
  context?: 'versionPair' | 'note';
  topic?: string;
};

export function matchAgentIntent(raw: string): AgentIntent | { clarify: string } | null {
  const text = raw.trim().replace(/\s+/g, ' ').replace(/^please /i, '');
  if (!text || text.length > 500) return null;
  const command = text.replace(/[.!?]+$/, '');
  const project = (value?: string) => value && !/^(?:(?:this|the|my|current) project)$/i.test(value)
    ? value + text.slice(command.length) : undefined;
  let m: RegExpExecArray | null;
  if ((m = /^(?:find|show(?: me)?|what is) (?:the )?(?:latest|newest|most recent) (?:version|revision)(?: (?:of|for|in) (.+))?$/i.exec(command))) {
    return { tool: 'find_latest_version', project: project(m[1]) };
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

export function resolveAgentProject<T extends { id: string; project_name: string }>(name: string, projects: T[]): T | undefined {
  const canonical = (value: string) => value.normalize('NFKC').toLowerCase().trim();
  let matches = projects.filter(p => canonical(p.project_name) === canonical(name));
  if (!matches.length && name.endsWith('.') && !name.endsWith('..')) {
    matches = projects.filter(p => canonical(p.project_name) === canonical(name.slice(0, -1)));
  }
  return matches.length === 1 ? matches[0] : undefined;
}

export function resolveAgentProjectId(
  intent: AgentIntent,
  projects: { id: string; project_name: string }[],
  selected: string,
  noteProjectId: string | undefined,
  recentProjectId: string,
): string | undefined {
  const candidate = intent.project ? resolveAgentProject(intent.project, projects)?.id
    : intent.context === 'note' ? noteProjectId
      : selected || recentProjectId || (projects.length === 1 ? projects[0].id : '');
  return projects.some(project => project.id === candidate) ? candidate : undefined;
}
