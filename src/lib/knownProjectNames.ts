/**
 * The project names Studio last listed to the composer, for the matcher's project-scoped measuring phrases
 * (agentIntent.ts matchScopedMeasuringIntent). The composer sets it whenever it reloads projects; the window's
 * answers to main (current_hint and the insight tools' Next commands checked through remoteIntentBridge.ts) read it,
 * so a sentence naming "Master Plan" routes there the way it does in the composer. Studio Remote's typed requests do
 * not: main sends only the phone's selected project name with them (remoteReceiver.ts). Cleared on sign-out and
 * account switch (remoteIntent.ts listenForRemoteIntent) and when the composer unmounts.
 * Names only: nothing here decides which project runs, the usual resolver still does that.
 */
let names: readonly string[] = [];

export function setKnownProjectNames(projects: readonly { project_name: string }[]): void {
  names = projects.map(project => project.project_name).filter(name => typeof name === 'string' && name.trim() !== '');
}

export function knownProjectNames(): readonly string[] {
  return names;
}
