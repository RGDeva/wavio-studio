/**
 * Disk-facing entry point for the manifest: reads a project file (never writes),
 * lists plug-in folders and checks whether referenced audio exists.
 * Electron-free so the integration test runs it against temporary folders.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { capability } from './capabilities';
import { inspectAbletonXml, inspectReaperText, type ProjectInspection } from './inspection';
import { buildProjectManifest, type IndexedProjectFile, type ProjectManifest } from './manifest';
import { MAC_PLUGIN_FOLDERS, scanInstalledPlugins, type InstalledPluginInventory } from './pluginInventory';

/** Project files above this size are not inspected, so a bad index can't stall Studio. */
const MAX_PROJECT_BYTES = 200 * 1024 * 1024;

export function readProjectInspection(projectFilePath: string, dawId: string | null):
  { inspection: ProjectInspection } | { inspection: null; reason: string } {
  const extension = path.extname(projectFilePath).toLowerCase();
  if (extension !== '.als' && extension !== '.rpp') {
    return { inspection: null, reason: capability(dawId, 'readTracks').limitation ?? 'Wavi does not read this project format.' };
  }
  try {
    const stat = fs.statSync(projectFilePath);
    if (!stat.isFile()) return { inspection: null, reason: 'The project file is not a regular file.' };
    if (stat.size > MAX_PROJECT_BYTES) return { inspection: null, reason: 'The project file is too large to inspect.' };
    const bytes = fs.readFileSync(projectFilePath);
    if (extension === '.als') return { inspection: inspectAbletonXml(gunzipSync(bytes).toString('utf8')) };
    return { inspection: inspectReaperText(bytes.toString('utf8')) };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { inspection: null, reason: code === 'ENOENT' ? 'The project file is not on disk.' : 'The project file could not be read.' };
  }
}

export function expandHome(folder: string, homeDirectory = os.homedir()): string {
  return folder.startsWith('~/') ? path.join(homeDirectory, folder.slice(2)) : folder;
}

export async function scanMacPluginFolders(homeDirectory = os.homedir()): Promise<InstalledPluginInventory | null> {
  if (process.platform !== 'darwin') return null;
  const inventory = await scanInstalledPlugins(
    MAC_PLUGIN_FOLDERS.map((folder) => expandHome(folder, homeDirectory)),
    (folder) => fs.promises.readdir(folder),
  );
  // Report folders by their ~ form so no home path leaves this function.
  return { ...inventory, unreadableFolders: inventory.unreadableFolders.map((folder) => folder.replace(homeDirectory, '~')) };
}

export async function buildManifestFromDisk(options: {
  dawId: string | null;
  projectName: string;
  projectFilePath: string;
  indexedFiles: IndexedProjectFile[];
  installedPlugins: InstalledPluginInventory | null;
  now?: () => Date;
}): Promise<ProjectManifest> {
  const projectFolder = path.dirname(options.projectFilePath);
  const result = readProjectInspection(options.projectFilePath, options.dawId);
  return buildProjectManifest({
    dawId: options.dawId,
    projectName: options.projectName,
    inspection: result.inspection,
    ...(result.inspection === null ? { inspectionUnavailableReason: result.reason } : {}),
    indexedFiles: options.indexedFiles,
    installedPlugins: options.installedPlugins,
    audioReferenceExists: (storedPath, relative) => {
      try {
        return fs.existsSync(relative ? path.resolve(projectFolder, storedPath) : storedPath);
      } catch {
        return null;
      }
    },
    generatedAt: (options.now ?? (() => new Date()))().toISOString(),
  });
}
