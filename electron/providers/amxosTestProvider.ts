/**
 * AMXOS — a labelled TEST provider.
 *
 * The real AMXOS daemon is proprietary and is not available here: no token is
 * configured and nothing listens on its port. This stands in so the gateway,
 * the approval flow and the result path can be exercised end to end before the
 * real runtime exists.
 *
 * It contains **no AMXOS algorithm** and makes no attempt to reproduce one. It
 * copies bytes and reports what it did. Every audible decision the real daemon
 * would make is absent on purpose.
 *
 * Three things keep it from being mistaken for the real thing:
 *
 *   - `isTestProvider: true` and a display name that says TEST, so any UI or
 *     log naming it says so too.
 *   - Output is written to a path the caller supplies and is checked for
 *     containment, because a stand-in that could scribble anywhere is a worse
 *     bug than a missing feature.
 *   - It refuses to overwrite its input. The source is the user's music.
 *
 * Swapping in the real provider means registering a different object with the
 * same id and verbs; nothing else in the gateway changes.
 */
import * as path from 'path';
import { createHash } from 'crypto';
import type { LocalProvider, ProviderDescription, ProviderResult, GatewayVerb } from './types';

const VERBS: readonly GatewayVerb[] = ['render.revision'];

export interface TestProviderFs {
  existsSync(p: string): boolean;
  readFileSync(p: string): Buffer;
  writeFileSync(p: string, data: Buffer): void;
  mkdirSync(p: string, opts: { recursive: true }): void;
}

export interface AmxosTestProviderOptions {
  /** Directory every output must stay inside. */
  outputRoot: string;
  fs: TestProviderFs;
  now?: () => Date;
}

export class AmxosTestProvider implements LocalProvider {
  readonly id = 'amxos';

  constructor(private readonly opts: AmxosTestProviderOptions) {}

  async describe(): Promise<ProviderDescription> {
    return {
      id: this.id,
      displayName: 'AMXOS (TEST PROVIDER — not the real renderer)',
      verbs: VERBS,
      available: true,
      isTestProvider: true,
      unavailableReason: undefined,
    };
  }

  async execute(verb: GatewayVerb, args: Record<string, unknown>): Promise<ProviderResult> {
    if (verb !== 'render.revision') {
      return { ok: false, error: `AMXOS test provider does not implement ${verb}.` };
    }

    const sourcePath = typeof args.sourcePath === 'string' ? args.sourcePath : '';
    const outputName = typeof args.outputName === 'string' ? args.outputName : '';
    const commandText = typeof args.commandText === 'string' ? args.commandText : '';
    const expectedSha256 = typeof args.expectedSha256 === 'string' ? args.expectedSha256 : null;

    if (!sourcePath || !outputName) {
      return { ok: false, error: 'render.revision needs sourcePath and outputName.' };
    }
    // A name, not a path: the caller chooses what the file is called, the
    // provider chooses where it goes.
    if (outputName.includes('/') || outputName.includes('\\') || outputName.includes('\0')) {
      return { ok: false, error: 'outputName must be a bare filename.' };
    }
    if (!this.opts.fs.existsSync(sourcePath)) {
      return { ok: false, error: 'Source audio not found.' };
    }

    const bytes = this.opts.fs.readFileSync(sourcePath);
    const actualSha = createHash('sha256').update(bytes).digest('hex');
    if (expectedSha256 && expectedSha256.replace(/^sha256:/i, '').toLowerCase() !== actualSha) {
      // The cloud job names the audio it means. Rendering a different file
      // than the one requested is worse than rendering nothing.
      return { ok: false, error: 'Source audio does not match the checksum in the request.' };
    }

    const outPath = path.join(this.opts.outputRoot, outputName);
    const root = path.resolve(this.opts.outputRoot);
    if (path.resolve(outPath) !== path.join(root, outputName) || !path.resolve(outPath).startsWith(root + path.sep)) {
      return { ok: false, error: 'Refusing to write outside the output folder.' };
    }
    if (path.resolve(outPath) === path.resolve(sourcePath)) {
      return { ok: false, error: 'Refusing to overwrite the source audio.' };
    }

    this.opts.fs.mkdirSync(root, { recursive: true });
    // A copy. No processing, because inventing one would misrepresent what
    // the real daemon does.
    this.opts.fs.writeFileSync(outPath, bytes);

    return {
      ok: true,
      data: {
        testProvider: true,
        note: 'TEST PROVIDER: the audio was copied unchanged. No AMXOS processing was performed.',
        outputPath: outPath,
        outputSha256: createHash('sha256').update(bytes).digest('hex'),
        sourceSha256: actualSha,
        commandText,
        renderedAt: (this.opts.now?.() ?? new Date()).toISOString(),
      },
    };
  }
}
