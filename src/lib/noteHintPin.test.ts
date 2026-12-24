import { describe, expect, it } from 'vitest';
import { pinAfterEdit, pinnedVersion, type SectionPin } from './noteHintPin';

const PIN: SectionPin = { projectId: 'p1', command: 'Play from 1:12 in Glass Harbor', position: '1:12', versionId: 'pv-3' };
const play = (text = PIN.command, extra: Partial<{ tool: string; projectId: string; position: string }> = {}) =>
  ({ tool: 'play_section', projectId: 'p1', text, position: '1:12', ...extra });

/** The composer's sequence: Details fills and pins, each send reads the pin and then spends it. */
function composer() {
  let pin: SectionPin | null = null;
  return {
    fill() { pin = PIN; },
    type(text: string) { pin = pinAfterEdit(pin, text); },
    send(text: string) {
      const used = pin;
      pin = null;
      return pinnedVersion(used, play(text));
    },
  };
}

describe('note hint version pin', () => {
  it('pins the filled command once; the same text sent again plays the latest', () => {
    const c = composer();
    c.fill();
    expect(c.send(PIN.command)).toBe('pv-3');
    expect(c.send(PIN.command)).toBeUndefined();
  });

  it('drops the pin when the input is edited away from the phrase, even if it is typed back', () => {
    const c = composer();
    c.fill();
    c.type('Play from 1:12 in Glass Harbo');
    c.type(PIN.command);
    expect(c.send(PIN.command)).toBeUndefined();
    // Edits that leave the exact phrase (as the fill itself does) keep it.
    const kept = composer();
    kept.fill();
    kept.type(`${PIN.command} `);
    expect(kept.send(PIN.command)).toBe('pv-3');
  });

  it('is spent by any send, so an unrelated command in between clears it', () => {
    const c = composer();
    c.fill();
    expect(c.send('Check the latest mix')).toBeUndefined();
    expect(c.send(PIN.command)).toBeUndefined();
  });

  it('applies only to the pinned project, phrase and position of a play', () => {
    expect(pinnedVersion(PIN, play())).toBe('pv-3');
    expect(pinnedVersion(PIN, play(PIN.command, { projectId: 'p2' }))).toBeUndefined();
    expect(pinnedVersion(PIN, play('Play from 1:12 in Night Drive'))).toBeUndefined();
    expect(pinnedVersion(PIN, play(PIN.command, { position: '2:40' }))).toBeUndefined();
    expect(pinnedVersion(PIN, play(PIN.command, { tool: 'check_mix' }))).toBeUndefined();
    expect(pinnedVersion(null, play())).toBeUndefined();
  });
});
