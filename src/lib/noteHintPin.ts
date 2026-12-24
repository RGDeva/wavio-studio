/**
 * The version pin a note hint's Details click puts on its play command.
 *
 * A note hint fills "Play from 1:12 in Glass Harbor" and pins it to the published version the note
 * is on, so the play opens that version even if a newer one is published meanwhile. The pin is for
 * that one filled command: it is used at most once, and it is dropped as soon as the input is
 * edited away from the phrase. Otherwise a later identical phrase (typed, or offered by the fix
 * list for a note on a newer version) would still play the old version, while the contract says a
 * command without a pin plays the latest.
 *
 * Kept free of React so the rule is tested directly.
 */

export type SectionPin = { projectId: string; command: string; position: string; versionId: string };

/** The pin after the input changed: kept only while the input is still exactly the pinned phrase. */
export function pinAfterEdit(pin: SectionPin | null, input: string): SectionPin | null {
  return pin && input.trim() === pin.command ? pin : null;
}

/**
 * The version to play for one sent command, if the pin applies to it. Sending always spends the
 * pin, whatever the command was, so the caller clears it.
 */
export function pinnedVersion(pin: SectionPin | null, request: { tool: string; projectId: string | null | undefined; text: string; position?: string }): string | undefined {
  if (!pin || request.tool !== 'play_section') return undefined;
  return pin.projectId === request.projectId && pin.command === request.text && request.position === pin.position ? pin.versionId : undefined;
}
