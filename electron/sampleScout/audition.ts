import { buildMediaUrl } from '../mediaProtocol';
import {
  bpmFromFileName, isLibrarySample, keyFromFileName, keyName, normalizeKey,
  parseSampleRole, scoutSamples, type LibraryFile, type SessionContext,
} from './sampleScout';

export interface SampleResult {
  id: string;
  name: string;
  source: string;
  licence: string;
  role: string | null;
  bpm: number | null;
  key: string | null;
  namedTempo: boolean;
  namedKey: boolean;
}

export interface SampleSource {
  search(query: string, signal: AbortSignal): Promise<SampleResult[]>;
  // Only for an explicit user request, never during search or selection.
  download?(id: string, signal: AbortSignal): Promise<void>;
}

export interface ScoutQuery {
  projectId: string;
  role?: string;
  limit?: number;
  similarId?: string;
}

function sampleFacts(file: LibraryFile) {
  const observed = normalizeKey(file.key_note);
  const key = observed ?? keyFromFileName(file.file_name);
  const loop = /loop|bpm/i.test(file.file_name) || file.role === 'loop';
  const measured = file.bpm && file.bpm > 0 && (loop || (file.duration ?? 0) >= 4) ? file.bpm : null;
  return {
    bpm: measured ?? bpmFromFileName(file.file_name, loop),
    key: key && keyName(key), namedTempo: !measured, namedKey: !observed,
  };
}

export function auditionResults(context: SessionContext, library: LibraryFile[], query: ScoutQuery) {
  const files = new Map(library.map(file => [file.id, file]));
  const seed = query.similarId ? files.get(query.similarId) : undefined;
  if (query.similarId && (!seed || !isLibrarySample(seed) || seed.project_id === context.projectId)) return null;
  const role = seed ? parseSampleRole(seed.role ?? '') ?? parseSampleRole(query.role ?? '') : null;
  const related = seed ? {
    ...context,
    requestedRole: role ?? context.requestedRole,
    inProject: {
      checksums: [...context.inProject.checksums, ...(seed.checksum ? [seed.checksum] : [])],
      fileNames: [...context.inProject.fileNames, seed.file_name],
    },
  } : context;
  const facts = seed && sampleFacts(seed);
  const pool = facts && !role ? library.filter(file => {
    const other = sampleFacts(file);
    return (facts.key && facts.key === other.key) || (facts.bpm && facts.bpm === other.bpm);
  }) : library;
  const { candidates } = scoutSamples(related, pool, query.limit);
  return {
    tempo: context.tempoBpm.status === 'unavailable' ? null : context.tempoBpm.value,
    key: context.key.status === 'unavailable' ? null : context.key.value,
    items: candidates.map(({ id, fileName, role }) => {
      const file = files.get(id)!;
      return {
        id, name: fileName, role: role ?? (/loop/i.test(fileName) ? 'loop' : null),
        source: /(?:^|[\\/])splice[\\/]/i.test(file.file_path) ? 'Local Splice folder' : 'Local library',
        licence: 'Not verified · check your rights',
        ...sampleFacts(file),
        media: buildMediaUrl(file.project_id ?? 'standalone', id),
      } satisfies SampleResult & { media: string | null };
    }),
  };
}

export type AuditionResults = NonNullable<ReturnType<typeof auditionResults>>;
