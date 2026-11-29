/**
 * The rules that decide what a workstation is allowed to advertise.
 *
 * All three were learned from a real staging heartbeat: 30 sessions, 9 of them
 * carrying production project ids, and every one of them offering Ableton's
 * transport to FL Studio and Pro Tools projects.
 */
import { describe, it, expect } from 'vitest';
import {
  cloudOriginFromApiBase, sameCloudOrigin, providerForDaw, sessionNameMatches,
} from './cloudProvenance';

const STAGING = 'https://wavi-staging-rgdevas-projects.vercel.app/api';
const PRODUCTION = 'https://wavi.stream/api';

describe('a cloud is identified by its host', () => {
  it('reduces an API base to a host', () => {
    expect(cloudOriginFromApiBase(STAGING)).toBe('wavi-staging-rgdevas-projects.vercel.app');
    expect(cloudOriginFromApiBase(PRODUCTION)).toBe('wavi.stream');
  });

  it('ignores the path, which is not part of the project namespace', () => {
    expect(sameCloudOrigin('https://wavi.stream/api', 'https://wavi.stream/api/v2')).toBe(true);
  });

  it('is case-insensitive about the host', () => {
    expect(sameCloudOrigin('https://WAVI.Stream/api', PRODUCTION)).toBe(true);
  });

  it('accepts a bare host that was stored without a scheme', () => {
    expect(sameCloudOrigin('wavi.stream', PRODUCTION)).toBe(true);
  });

  it('returns null rather than throwing on nonsense', () => {
    for (const bad of [null, undefined, '', 'not a url', '   ']) {
      expect(cloudOriginFromApiBase(bad as any)).toBeNull();
    }
  });
});

describe('production project ids are never advertised to staging', () => {
  it('refuses to match two different deployments', () => {
    expect(sameCloudOrigin(PRODUCTION, STAGING)).toBe(false);
    expect(sameCloudOrigin(STAGING, PRODUCTION)).toBe(false);
  });

  it('treats unknown provenance as not mine', () => {
    // The rows that caused this: synced before provenance was recorded, so
    // they could have come from either cloud. Assuming they are the current
    // one is the bug, not the fix.
    expect(sameCloudOrigin(null, STAGING)).toBe(false);
    expect(sameCloudOrigin(undefined, STAGING)).toBe(false);
    expect(sameCloudOrigin('', STAGING)).toBe(false);
  });

  it('refuses when the current origin is unknown too', () => {
    expect(sameCloudOrigin(STAGING, null)).toBe(false);
  });
});

describe('a DAW maps to the one provider that can drive it', () => {
  it('maps the DAWs there are providers for', () => {
    expect(providerForDaw('Ableton Live')).toBe('ableton');
    expect(providerForDaw('ableton live 12 suite')).toBe('ableton');
    expect(providerForDaw('FL Studio')).toBe('fl-studio');
    expect(providerForDaw('AMXOS')).toBe('amxos');
  });

  it('gives no provider for a DAW nothing here can drive', () => {
    // These are the 3 Pro Tools projects that were being offered Ableton's
    // transport. There is no Pro Tools provider; the honest answer is none.
    for (const daw of ['Pro Tools', 'Logic Pro', 'Cubase', 'Reaper', 'Studio One', '', null, undefined]) {
      expect(providerForDaw(daw as any), String(daw)).toBeNull();
    }
  });

  it('never maps one DAW to another DAW provider', () => {
    expect(providerForDaw('FL Studio')).not.toBe('ableton');
    expect(providerForDaw('Pro Tools')).not.toBe('ableton');
  });
});

describe('an open session narrows the advertisement only when it is named', () => {
  it('matches a saved Set against the project name, ignoring extension and case', () => {
    expect(sessionNameMatches('Stratosphere.als', 'Stratosphere')).toBe(true);
    expect(sessionNameMatches('stratosphere', 'Stratosphere.als')).toBe(true);
    expect(sessionNameMatches('/Users/x/Music/Deep Cut.als', 'Deep Cut')).toBe(true);
  });

  it('excludes a project that is plainly not the open one', () => {
    expect(sessionNameMatches('Stratosphere.als', 'Something Else')).toBe(false);
  });

  it('does not guess when the DAW reports no name', () => {
    // An unsaved Live Set answers name: "". Narrowing to one project then
    // would be a coin toss, and the wrong guess silently hides every other
    // project from the cloud.
    expect(sessionNameMatches('', 'Anything')).toBe(true);
    expect(sessionNameMatches(null, 'Anything')).toBe(true);
    expect(sessionNameMatches(undefined, 'Anything')).toBe(true);
  });

  it('refuses a project with no name of its own once the DAW named one', () => {
    expect(sessionNameMatches('Stratosphere.als', '')).toBe(false);
    expect(sessionNameMatches('Stratosphere.als', null)).toBe(false);
  });
});
