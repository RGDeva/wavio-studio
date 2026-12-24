import { ipcMain, shell, type WebContents, type IpcMainInvokeEvent } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { getFileById, getProjectById, getSampleLibraryFiles } from '../db';
import { authorizeAsset } from '../mediaProtocol';
import { isLibrarySample, parseSampleRole, sessionContextFromManifest, type LibraryFile } from './sampleScout';
import { auditionResults, type ScoutQuery } from './audition';

export function registerAudition(deps: {
  contents: () => WebContents | undefined;
  session: () => string | null;
  roots: () => string[];
  manifest: (id: string) => Promise<Parameters<typeof sessionContextFromManifest>[0]>;
}) {
  function trusted(event: IpcMainInvokeEvent) {
    return event.sender === deps.contents() && event.senderFrame === event.sender.mainFrame && deps.session();
  }

  ipcMain.handle('scout:list', async (event, query: ScoutQuery) => {
    const session = trusted(event);
    if (!session || typeof query?.projectId !== 'string' || query.projectId.length > 128 ||
        !getProjectById(query.projectId) || (query.limit !== undefined && !Number.isFinite(query.limit)) ||
        (query.role !== undefined && (typeof query.role !== 'string' || query.role.length > 128))) return null;
    const role = query.role ? parseSampleRole(query.role) : undefined;
    if (role === null) return null;
    const manifest = await deps.manifest(query.projectId);
    if (trusted(event) !== session) return null;
    const library = getSampleLibraryFiles();
    const context = sessionContextFromManifest(manifest, query.projectId,
      library.filter(file => file.project_id === query.projectId), role);
    return auditionResults(context, library, query);
  });

  ipcMain.handle('scout:splice', async (event, role: unknown) => {
    if (!trusted(event) || typeof role !== 'string' || role.length > 64) return false;
    const term = role === 'samples' ? role : parseSampleRole(role);
    if (!term) return false;
    await shell.openExternal('https://splice.com/sounds/search?q=' + encodeURIComponent(term));
    return true;
  });

  ipcMain.handle('scout:drag', (event, id: unknown) => {
    if (!trusted(event) || typeof id !== 'string' || !/^[\w-]{1,128}$/.test(id)) return false;
    const file = getFileById(id) as LibraryFile | undefined;
    if (!file || !isLibrarySample(file)) return false;
    const asset = authorizeAsset(file.project_id ?? 'standalone', id, () => file, deps.roots(), fs);
    if (!asset.ok || !asset.size || path.basename(asset.filePath) !== file.file_name) return false;
    const icon = path.join(__dirname, '../../dist/icon.png');
    event.sender.startDrag({ file: asset.filePath, icon: fs.existsSync(icon) ? icon : path.join(__dirname, '../../public/icon.png') });
    return true;
  });
}
