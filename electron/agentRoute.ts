/**
 * Whether one answer of the composer's matcher (src/lib/agentIntent.ts matchAgentIntent) is
 * exactly a given tool with exactly given fields. Shared by the proactive hints in the renderer
 * (src/lib/proactiveHints.ts routesExactly) and the main process, which reads the matcher's
 * answer through the window (remoteIntentBridge.ts) because it cannot import the matcher.
 *
 * Dependency free on purpose: the renderer bundle imports this file, so it must not pull in
 * Node modules.
 */
export type ExactRoute = {
  tool: string;
  fields: Record<string, string>;
  /**
   * When present, the answer must also name exactly this project (undefined: no project named)
   * and need no conversation context, so the command runs the same however it is sent.
   */
  project?: { name: string | undefined };
};

export function intentRoutesExactly(answer: unknown, route: ExactRoute): boolean {
  if (!answer || typeof answer !== 'object' || Array.isArray(answer)) return false;
  const intent = answer as Record<string, unknown>;
  if (intent.tool !== route.tool) return false;
  const got = intent.fields && typeof intent.fields === 'object' && !Array.isArray(intent.fields) ? intent.fields as Record<string, unknown> : {};
  const keys = Object.keys(route.fields);
  if (Object.keys(got).length !== keys.length || !keys.every(key => got[key] === route.fields[key])) return false;
  if (route.project && (intent.project !== route.project.name || intent.context !== undefined)) return false;
  return true;
}
