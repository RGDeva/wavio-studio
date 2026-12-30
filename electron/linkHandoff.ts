import fs from 'fs';
import os from 'os';
import path from 'path';
import { createHash, randomUUID } from 'crypto';
import { allowedStems, downloadPack, extractStems } from './stemArchive';
import { buildRecipientHandoff, type RecipientFile } from './recipientHandoff';
import { planRestoreAdoption } from './restoreAdoption';
import { describeResolution, resolvePluginRecipe, validatePluginRecipe, MAX_RECIPE_BYTES } from './pluginRecipes/recipe';
import type { InstalledPluginInventory } from './projectManifest/pluginInventory';

type Marker = { seconds: number; name: string };
const invalid = () => Error('Invalid handoff metadata.');
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const targets = ['reaper', 'ableton', 'fl-studio', 'logic', 'pro-tools'] as const;

function readHandoff(value: unknown) {
  if (!object(value) || Object.keys(value).some(k => !['markers', 'recipe', 'aligned'].includes(k)) ||
      value.aligned !== true || !Array.isArray(value.markers) || value.markers.length > 256) throw invalid();
  const markers: Marker[] = value.markers.map(m => {
    if (!object(m) || Object.keys(m).length !== 2 || typeof m.seconds !== 'number' ||
        !Number.isFinite(m.seconds) || m.seconds < 0 || m.seconds > 86400 ||
        typeof m.name !== 'string' || !/^[\p{L}\p{N} _().-]{1,80}$/u.test(m.name)) throw invalid();
    return { seconds: m.seconds, name: m.name };
  });
  if (value.recipe === undefined) return { markers };
  const checked = validatePluginRecipe(value.recipe);
  if (!checked.ok || Buffer.byteLength(JSON.stringify(value.recipe)) > MAX_RECIPE_BYTES) throw invalid();
  JSON.stringify(value.recipe, (_, v) => {
    if (typeof v === 'string' && v !== 'wavi.plugin-recipe/1' && /[\\/]/.test(v)) throw invalid();
    return v;
  });
  return { markers, recipe: checked.recipe };
}

export async function withLocalRecipe(link: Record<string, unknown>, scan: () => Promise<InstalledPluginInventory | null>) {
  if (link.error || !link.handoff) return link;
  try {
    const { recipe } = readHandoff(link.handoff);
    const inventory = recipe ? await scan().catch(() => null) : null;
    const reports = recipe && Object.fromEntries(targets.map(target =>
      [target, describeResolution(resolvePluginRecipe(recipe, inventory, target))]));
    return { ...link, reports, aligned: true };
  } catch {
    return { error: 'Invalid handoff attachment.' };
  }
}

function duration(wav: Buffer) {
  const bad = () => Error('Expected uncompressed PCM or float WAV stems.');
  if (wav.toString('latin1', 0, 4) !== 'RIFF' || wav.toString('latin1', 8, 12) !== 'WAVE' ||
      wav.readUInt32LE(4) + 8 !== wav.length) throw bad();
  let rate = 0, block = 0;
  for (let at = 12; at + 8 <= wav.length;) {
    const type = wav.toString('latin1', at, at + 4);
    const length = wav.readUInt32LE(at + 4);
    at += 8;
    if (at + length > wav.length) throw bad();
    if (type === 'fmt ') {
      const format = wav.readUInt16LE(at);
      const channels = wav.readUInt16LE(at + 2);
      rate = wav.readUInt32LE(at + 4);
      block = wav.readUInt16LE(at + 12);
      const bits = wav.readUInt16LE(at + 14);
      if (length < 16 || ![1, 3].includes(format) || channels < 1 || channels > 64 ||
          !(format === 1 ? [8,16,24,32] : [32,64]).includes(bits) ||
          rate < 8000 || rate > 768000 || block !== channels * bits / 8 ||
          wav.readUInt32LE(at + 8) !== rate * block) throw bad();
    }
    if (type === 'data' && length && block && length % block === 0) return length / block / rate;
    at += length + (length & 1);
  }
  throw bad();
}

const sha = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

function buildReaper(link: Record<string, unknown>, sourceProjectDir: string, projectDir: string,
  stems: Awaited<ReturnType<typeof extractStems>>) {
  const { markers } = readHandoff(link.handoff);
  const { projectId, versionId, shareId, version } = link;
  if (typeof projectId !== 'string' || !projectId || typeof versionId !== 'string' || !versionId ||
      typeof shareId !== 'string' || !shareId || !object(version) ||
      typeof version.bpm !== 'number' || !(version.bpm >= 1 && version.bpm <= 960)) throw invalid();
  const now = new Date().toISOString();
  const projectName = object(link.project) && typeof link.project.name === 'string' ? link.project.name : 'Handoff';
  const result = buildRecipientHandoff({
    sourceProjectDir, handoffRoot: projectDir, projectName, generatedAt: now,
    bpm: version.bpm, targetDawId: 'reaper', sourceDawId: typeof version.daw === 'string' ? version.daw : null,
    lineage: { sourceProjectRef: projectId, sourceVersionRef: versionId },
  }, stems);
  if (!result.ok || result.verified.length !== stems.length || !stems.length) throw Error('Incomplete handoff.');
  const lines = ['<REAPER_PROJECT 0.1 "Wavi" 0', '  TEMPO ' + version.bpm + ' 4 4'];
  markers.forEach((m, i) => lines.push('  MARKER ' + (i+1) + ' ' + m.seconds + ' "' + m.name + '" 0 0 1 B'));
  const names = new Map(stems.map(f => [f.file_name, f.label]));
  const restoredAssets = result.verified.map(file => {
    if (!/^stems\/Stem-\d+\.wav$/.test(file.to)) throw invalid();
    const absolutePath = path.join(projectDir, file.to);
    const bytes = fs.readFileSync(absolutePath);
    if (sha(bytes) !== file.sha256) throw Error('WAV verification failed.');
    lines.push('  <TRACK', '    NAME "' + (names.get(path.basename(file.to)) || path.basename(file.to, '.wav')) + '"',
      '    <ITEM', '      POSITION 0', '      LENGTH ' + duration(bytes),
      '      <SOURCE WAVE', '        FILE "' + file.to + '"', '      >', '    >', '  >');
    return { absolutePath, sha256: file.sha256, fileSize: file.bytes, role: 'stem' };
  });
  const rpp = lines.concat('>', '').join('\n');
  const dawProjectPath = path.join(projectDir, 'Handoff.rpp');
  fs.writeFileSync(dawProjectPath, rpp, { flag: 'wx' });
  if (fs.readFileSync(dawProjectPath, 'utf8') !== rpp) throw Error('Project verification failed.');
  restoredAssets.push({ absolutePath: dawProjectPath, fileSize: Buffer.byteLength(rpp), role: 'project', sha256: sha(rpp) });
  const permission = link.collaboratorMode === 'comment' ? 'comment' : 'view';
  const plan = planRestoreAdoption({ projectDir, dawProjectPath, projectName, projectFileSize: Buffer.byteLength(rpp),
    restoredAssets, sourceProjectId: projectId, sourceVersionId: versionId, collaboratorPermission: permission,
    dawType: 'reaper', restoreId: shareId, now, newId: randomUUID });
  if (!plan.ok || plan.skipped.length) throw invalid();
  return { plan, record: {
    source_project_id: projectId, source_version_id: versionId, share_id: shareId,
    owner_user_id: null, local_checkout_id: randomUUID(), collaborator_permission: permission,
    parent_version_id: versionId, local_project_path: dawProjectPath, project_name: projectName,
    daw_type: 'reaper', file_count: restoredAssets.length,
    total_size: restoredAssets.reduce((n, f) => n + f.fileSize, 0),
    sha256_manifest: sha(JSON.stringify(restoredAssets.map(f => f.sha256))), restored_at: now, last_opened_at: null,
  } };
}

export async function restoreReaper(link: Record<string, unknown>, destination: string, apiBase: string, token: string) {
  let temp: string | undefined, output: string | undefined;
  try {
    if (link.error || !/^[\w-]+$/.test(token) || !path.isAbsolute(destination) ||
        !fs.lstatSync(destination).isDirectory() || fs.realpathSync(destination) === path.parse(destination).root) throw invalid();
    readHandoff(link.handoff);
    allowedStems(link.files);
    temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wavi-stems-'));
    const zip = path.join(temp, 'pack.zip');
    const response = await fetch(apiBase.replace(/\/$/, '') + '/project-link/' + token + '/download',
      { redirect: 'error', signal: AbortSignal.timeout(300000) });
    await downloadPack(response, zip);
    const stems = await extractStems(zip, temp, link.files as RecipientFile[]);
    if (fs.realpathSync(destination) !== destination) throw invalid();
    output = fs.mkdtempSync(path.join(destination, 'Wavi-REAPER-'));
    const { record, plan } = buildReaper(link, temp, output, stems);
    const db = await import('./db');
    const restored = db.getDb().transaction(() => {
      const row = db.insertRestoredProject(record);
      db.upsertProject(plan.project);
      for (const file of plan.files) db.upsertFile(file);
      db.updateProjectSyncStatus(plan.project.id, 'pending', plan.cloud.cloudProjectId, plan.cloud.parentVersionId);
      return row;
    })();
    return { ok: true, projectDir: output, portable: true, restoreId: restored.id, adoptedProjectId: plan.project.id,
      canPublishChildVersion: plan.canPublishChildVersion };
  } catch {
    if (output) fs.rmSync(output, { recursive: true, force: true });
    return { error: 'extraction_failure', detail: 'Check the destination, version tempo and aligned WAV stem checksums. Only uncompressed WAV stems are supported.' };
  } finally {
    if (temp) fs.rmSync(temp, { recursive: true, force: true });
  }
}
