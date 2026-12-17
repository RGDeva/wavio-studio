/**
 * Installed plugin inventory and "which plugins am I missing?".
 *
 * Wavi reads plugin bundle NAMES from the standard macOS plug-in folders. It
 * never loads, scans or validates a plugin. Bundle names and the names a
 * project stores differ ("FabFilter Pro-Q 3.vst3" vs "Pro-Q 3"), so a match is
 * an inference, and so is a miss. Results say so.
 */
import type { InspectedPlugin } from './inspection';

export const MAC_PLUGIN_FOLDERS = [
  '/Library/Audio/Plug-Ins/Components',
  '/Library/Audio/Plug-Ins/VST',
  '/Library/Audio/Plug-Ins/VST3',
  '/Library/Audio/Plug-Ins/CLAP',
  '~/Library/Audio/Plug-Ins/Components',
  '~/Library/Audio/Plug-Ins/VST',
  '~/Library/Audio/Plug-Ins/VST3',
  '~/Library/Audio/Plug-Ins/CLAP',
] as const;

const BUNDLE_EXTENSIONS = /\.(component|vst3?|clap)$/i;

export interface InstalledPluginInventory {
  /** Bundle names without extension, e.g. "FabFilter Pro-Q 3". */
  bundleNames: string[];
  /** Folders that could not be read. An unreadable folder makes misses less certain. */
  unreadableFolders: string[];
}

export type PluginInstallation =
  | { state: 'ships-with-daw' }
  | { state: 'found'; matchedBundle: string }
  | { state: 'not-found' }
  | { state: 'unknown'; reason: string };

const normalize = (text: string) => text.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '');

/** Reads folder listings through an injected reader so tests never touch the disk. */
export async function scanInstalledPlugins(
  folders: readonly string[],
  listFolder: (folder: string) => Promise<string[]>,
): Promise<InstalledPluginInventory> {
  const bundleNames = new Set<string>();
  const unreadableFolders: string[] = [];
  for (const folder of folders) {
    try {
      for (const entry of await listFolder(folder)) {
        if (BUNDLE_EXTENSIONS.test(entry)) bundleNames.add(entry.replace(BUNDLE_EXTENSIONS, ''));
      }
    } catch {
      unreadableFolders.push(folder);
    }
  }
  return { bundleNames: [...bundleNames].sort(), unreadableFolders };
}

export function pluginInstallation(plugin: InspectedPlugin, inventory: InstalledPluginInventory | null): PluginInstallation {
  if (plugin.format === 'native') return { state: 'ships-with-daw' };
  if (!inventory) return { state: 'unknown', reason: 'Installed plugins were not scanned on this computer.' };
  const pluginName = normalize(plugin.name);
  if (!pluginName) return { state: 'unknown', reason: 'The project stores no plugin name.' };
  const withVendor = plugin.vendor ? normalize(plugin.vendor) + pluginName : null;
  const matchedBundle = inventory.bundleNames.find((bundle) => {
    const bundleName = normalize(bundle);
    if (bundleName === pluginName || bundleName === withVendor) return true;
    // "FabFilter Pro-Q 3" contains "Pro-Q 3". Short names ("EQ") would match anything.
    return pluginName.length >= 4 && bundleName.includes(pluginName);
  });
  if (matchedBundle) return { state: 'found', matchedBundle };
  if (inventory.unreadableFolders.length > 0) {
    return { state: 'unknown', reason: `Some plug-in folders could not be read (${inventory.unreadableFolders.length}).` };
  }
  return { state: 'not-found' };
}
