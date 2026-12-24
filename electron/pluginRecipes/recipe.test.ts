import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAgentCommandExecutor } from '../agentCommands';
import { inspectAbletonXml, inspectReaperText } from '../projectManifest/inspection';
import type { InstalledPluginInventory } from '../projectManifest/pluginInventory';
import {
  PLUGIN_RECIPE_SCHEMA, STOCK_SUBSTITUTES, SUBSTITUTE_LABEL, buildPluginRecipe, recipeFileName, resolvePluginRecipe,
  serializeRecipe, validatePluginRecipe, type PluginRecipe,
} from './recipe';
import { createRecipeService, findTrack, resolveRecipePath } from './recipeService';

const fixture = (name: string) => fs.readFileSync(path.join(__dirname, '../projectManifest/fixtures', name), 'utf8');
const als = inspectAbletonXml(fixture('glass-harbor-mini.als.xml'));
const rpp = inspectReaperText(fixture('glass-harbor-mini.rpp'));
const createdAt = '2026-12-24T10:00:00.000Z';
const leadVoxAls = () => buildPluginRecipe({ dawId: 'ableton', projectFormat: 'ableton-als', track: als.tracks[0], createdAt });
const leadVoxRpp = () => buildPluginRecipe({ dawId: 'reaper', projectFormat: 'reaper-rpp', track: rpp.tracks[0], createdAt });
const inventory = (formats: Record<string, Array<'au' | 'vst2' | 'vst3' | 'clap'>>, unreadableFolders: string[] = []): InstalledPluginInventory =>
  ({ bundleNames: Object.keys(formats).sort(), bundleFormats: formats, unreadableFolders });

const temporary: string[] = [];
afterEach(() => {
  for (const folder of temporary.splice(0)) fs.rmSync(folder, { recursive: true, force: true });
});
function tempDir(prefix: string) {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  temporary.push(folder);
  return folder;
}

describe('device chain inspection', () => {
  it('reads Live’s full chain in signal order with built-in devices, on/off state and stored plugin parameters', () => {
    expect(als.tracks[0].devices).toEqual([
      { name: 'EQ Eight', format: 'native', dawNative: true, nativeId: 'Eq8', enabled: true },
      { name: 'Pro-Q 3', vendor: 'FabFilter', format: 'vst3', dawNative: false, enabled: true,
        parameters: [{ name: 'Band 1 Frequency', value: 0.4125 }, { name: 'Band 1 Gain', value: 0.55 }] },
      { name: 'Compressor', format: 'native', dawNative: true, nativeId: 'Compressor2', enabled: false },
    ]);
    // Self-closing devices carry no On element, so their state stays unknown rather than "on".
    expect(als.tracks[3].devices).toEqual([{ name: 'Reverb', format: 'native', dawNative: true, nativeId: 'Reverb' }]);
    // The third-party plugin list the manifest uses is unchanged.
    expect(als.tracks[0].plugins).toEqual([{ name: 'Pro-Q 3', vendor: 'FabFilter', format: 'vst3' }]);
  });

  it('flags devices inside a Live rack and keeps the rack itself as a slot', () => {
    const xml = `<Ableton><LiveSet><Tracks><AudioTrack Id="1"><Name><EffectiveName Value="Bus" /></Name>
      <DeviceChain><DeviceChain><Devices>
        <AudioEffectGroupDevice Id="1"><On><Manual Value="true" /></On><Branches><AudioEffectBranch><DeviceChain><AudioToAudioDeviceChain><Devices>
          <Saturator Id="2"><On><Manual Value="true" /></On></Saturator>
        </Devices></AudioToAudioDeviceChain></DeviceChain></AudioEffectBranch></Branches></AudioEffectGroupDevice>
        <SomeFutureDevice Id="3" />
      </Devices></DeviceChain></DeviceChain></AudioTrack></Tracks></LiveSet></Ableton>`;
    expect(inspectAbletonXml(xml).tracks[0].devices).toEqual([
      { name: 'Audio Effect Rack', format: 'native', dawNative: true, nativeId: 'AudioEffectGroupDevice', enabled: true },
      { name: 'Saturator', format: 'native', dawNative: true, nativeId: 'Saturator', enabled: true, insideRack: true },
      { name: 'Live device (SomeFutureDevice)', format: 'native', dawNative: true, nativeId: 'SomeFutureDevice' },
    ]);
  });

  it('reads REAPER’s insert chain with bypass state, and ignores take FX', () => {
    expect(rpp.tracks[0].devices).toEqual([
      { name: 'Pro-Q 3', vendor: 'FabFilter', format: 'vst3', dawNative: false, enabled: true },
      { name: 'utility/volume', format: 'native', dawNative: true, enabled: false },
    ]);
    expect(rpp.tracks[1].devices?.map((device) => [device.name, device.dawNative])).toEqual([['Keyscape', false], ['ReaEQ', true]]);
    const withTakeFx = inspectReaperText(`<REAPER_PROJECT\n<TRACK\nNAME "Gtr"\n<ITEM\n<TAKEFX\n<VST "VST3: Saturn 2 (FabFilter)" "" 0\n>\n>\n>\n>\n>`);
    expect(withTakeFx.tracks[0].plugins).toHaveLength(1);
    expect(withTakeFx.tracks[0].devices).toEqual([]);
  });
});

describe('wavi.plugin-recipe/1', () => {
  it('records slots with provenance per field and marks parameters unavailable where they are not read', () => {
    const recipe = leadVoxAls();
    expect(recipe).toMatchObject({ schema: PLUGIN_RECIPE_SCHEMA, createdAt,
      source: { dawId: 'ableton', dawDisplayName: 'Ableton Live', projectFormat: 'ableton-als' }, track: { name: 'Lead Vox', kind: 'audio' } });
    expect(recipe.slots.map((slot) => [slot.position, slot.name, slot.format, slot.dawNative])).toEqual([
      [1, 'EQ Eight', 'native', true], [2, 'Pro-Q 3', 'vst3', false], [3, 'Compressor', 'native', true],
    ]);
    const [eq, proQ, comp] = recipe.slots;
    expect(eq.vendor).toEqual({ status: 'unavailable', reason: expect.stringContaining('Built into Ableton Live') });
    expect(eq.parameters).toEqual({ status: 'unavailable', reason: 'Wavi does not read Live device parameters yet.' });
    expect(eq.category).toMatchObject({ status: 'inferred', value: 'eq' });
    expect(proQ.vendor).toEqual({ status: 'observed', value: 'FabFilter' });
    expect(proQ.parameters).toEqual({ status: 'observed', unit: 'host-normalized', values: [
      { name: 'Band 1 Frequency', value: 0.4125 }, { name: 'Band 1 Gain', value: 0.55 }] });
    expect(comp.enabled).toEqual({ status: 'observed', value: false });
    expect(recipe.neverIncluded).toContain('License keys, serials or account data');

    const reaper = leadVoxRpp();
    expect(reaper.slots[0].parameters).toEqual({ status: 'unavailable', reason: expect.stringContaining('opaque binary chunk') });
    expect(reaper.slots[1]).toMatchObject({ name: 'utility/volume', dawNative: true, enabled: { status: 'observed', value: false },
      category: { status: 'unavailable' } });
  });

  it('never carries a path, binary state or license data, and its file name is a plain name', () => {
    const json = serializeRecipe(leadVoxAls()) + serializeRecipe(leadVoxRpp());
    expect(json).not.toMatch(/\/Users\/|Samples\/|\.wav|ZXE=|1234<56789>|\.vst3"/);
    expect(recipeFileName('Lead Vox')).toBe('Lead Vox.wavi-recipe.json');
    expect(recipeFileName('../../etc/x', 2)).toBe('etc-x 2.wavi-recipe.json');
  });

  it('round-trips through strict validation and rejects anything unexpected', () => {
    const recipe = leadVoxAls();
    expect(validatePluginRecipe(JSON.parse(serializeRecipe(recipe)))).toEqual({ ok: true, recipe });
    const mutate = (change: (value: Record<string, any>) => void) => {
      const copy = JSON.parse(serializeRecipe(recipe));
      change(copy);
      return validatePluginRecipe(copy);
    };
    expect(mutate((value) => { value.schema = 'wavi.plugin-recipe/2'; })).toMatchObject({ ok: false, unsupportedVersion: true });
    expect(mutate((value) => { value.schema = 'something-else'; })).toMatchObject({ ok: false, unsupportedVersion: false });
    expect(mutate((value) => { value.pluginState = 'ZXE='; })).toMatchObject({ ok: false, reason: expect.stringContaining('unexpected field') });
    expect(mutate((value) => { value.slots[1].stateChunk = 'AAAA'; })).toMatchObject({ ok: false });
    expect(mutate((value) => { value.slots[0].name = '/Library/Audio/Plug-Ins/VST3/x.vst3'; })).toMatchObject({ ok: false, reason: expect.stringContaining('file path') });
    expect(mutate((value) => { value.slots[1].parameters.values[0].value = 7; })).toMatchObject({ ok: false });
    expect(mutate((value) => { value.slots[0].position = 2; })).toMatchObject({ ok: false, reason: expect.stringContaining('out of order') });
    expect(mutate((value) => { value.source.dawId = 'bitwig'; })).toMatchObject({ ok: false });
    expect(mutate((value) => { value.slots[0].enabled = { status: 'guessed', value: true }; })).toMatchObject({ ok: false });
    expect(validatePluginRecipe([])).toMatchObject({ ok: false });
    expect(validatePluginRecipe(null)).toMatchObject({ ok: false });
  });
});

describe('recipient resolution', () => {
  it('reports exact installs, other formats, missing plugins and built-in devices, with honest substitutes', () => {
    const recipe = leadVoxAls();
    const exact = resolvePluginRecipe(recipe, inventory({ 'FabFilter Pro-Q 3': ['vst3', 'au'] }), 'reaper');
    expect(exact.slots.map((slot) => slot.status)).toEqual(['daw_native_not_portable', 'installed', 'daw_native_not_portable']);
    expect(exact.slots[1]).toMatchObject({ match: { bundle: 'FabFilter Pro-Q 3', certainty: 'inferred' }, substitute: null });
    expect(exact.slots[0].substitute).toEqual({ kind: 'suggested', category: 'eq', label: SUBSTITUTE_LABEL, options: ['ReaEQ'] });
    expect(exact.slots[2].substitute).toMatchObject({ options: ['ReaComp'] });
    expect(exact.slots[1].settings).toContain('host-normalized');

    expect(resolvePluginRecipe(recipe, inventory({ 'FabFilter Pro-Q 3': ['au'] }), 'reaper').slots[1])
      .toMatchObject({ status: 'installed_other_format', substitute: null });
    // FL Studio cannot load AU at all, so an AU-only install still needs a substitute.
    const auOnly = resolvePluginRecipe(recipe, inventory({ 'FabFilter Pro-Q 3': ['au'] }), 'fl-studio').slots[1];
    expect(auOnly).toMatchObject({ status: 'installed_other_format', detail: expect.stringContaining('FL Studio cannot load AU'),
      substitute: { options: ['Fruity Parametric EQ 2'] } });
    expect(resolvePluginRecipe(recipe, inventory({ 'FabFilter Pro-Q 3': ['vst3'] }), 'pro-tools').slots[1].detail).toContain('AAX');

    const missing = resolvePluginRecipe(recipe, inventory({}), 'logic').slots[1];
    expect(missing).toMatchObject({ status: 'missing', substitute: { kind: 'suggested', options: ['Channel EQ'], label: SUBSTITUTE_LABEL } });
    expect(missing.settings).toContain('do not apply to a substitute');
  });

  it('treats built-in devices as available in their own DAW, and is honest when it cannot check', () => {
    const same = resolvePluginRecipe(leadVoxAls(), inventory({}), 'ableton');
    expect(same.slots.map((slot) => slot.status)).toEqual(['installed', 'missing', 'installed']);
    const unscanned = resolvePluginRecipe(leadVoxAls(), null, 'reaper');
    expect(unscanned.slots[1]).toMatchObject({ status: 'unknown', substitute: null });
    const unreadable = resolvePluginRecipe(leadVoxAls(), inventory({}, ['/Library/Audio/Plug-Ins/VST3']), 'reaper');
    expect(unreadable.slots[1].status).toBe('unknown');
    expect(unreadable.caveats.join(' ')).toContain('could not be read');
  });

  it('suggests a stock substitute per DAW for each curated category, and none for unknown plugins', () => {
    for (const daw of ['ableton', 'fl-studio', 'reaper', 'logic', 'pro-tools'] as const) {
      for (const category of ['eq', 'compressor', 'limiter', 'reverb', 'delay', 'saturation', 'de-esser'] as const) {
        expect(STOCK_SUBSTITUTES[daw][category]?.options.length, `${daw} ${category}`).toBeGreaterThan(0);
      }
    }
    const recipe: PluginRecipe = { ...leadVoxAls(), slots: [] };
    const slot = (name: string): PluginRecipe['slots'][number] => ({ position: recipe.slots.length + 1, name, vendor: { status: 'unavailable', reason: 'x' },
      format: 'vst3', dawNative: false, insideRack: false, enabled: { status: 'unavailable', reason: 'x' },
      category: { status: 'unavailable', reason: 'x' }, parameters: { status: 'unavailable', reason: 'x' } });
    for (const name of ['Pro-L 2', 'ValhallaVintageVerb', 'EchoBoy', 'Decapitator', 'Pro-DS', 'CLA-76', 'Soothe2']) recipe.slots.push(slot(name));
    const resolved = resolvePluginRecipe(recipe, inventory({}), 'pro-tools').slots;
    expect(resolved.map((entry) => entry.substitute?.kind === 'suggested' ? entry.substitute.category : 'none'))
      .toEqual(['limiter', 'reverb', 'delay', 'saturation', 'de-esser', 'compressor', 'none']);
    expect(resolved[1].substitute).toMatchObject({ options: ['D-Verb'] });
    expect(resolved[6].substitute).toEqual({ kind: 'none', reason: expect.stringContaining('will not guess') });
  });
});

describe('track lookup', () => {
  it('matches exact names, spoken words and positions, and asks when it is not sure', () => {
    expect(findTrack(als.tracks, 'lead vox')).toMatchObject({ track: { name: 'Lead Vox' } });
    expect(findTrack(als.tracks, 'vocal')).toMatchObject({ track: { name: 'Lead Vox' } });
    expect(findTrack(als.tracks, 'the lead vocal track')).toMatchObject({ track: { name: 'Lead Vox' } });
    expect(findTrack(als.tracks, '#3')).toMatchObject({ track: { name: 'Drums' } });
    expect(findTrack(als.tracks, '#9')).toMatchObject({ status: 'not_found' });
    expect(findTrack(als.tracks, 'strings')).toMatchObject({ status: 'not_found', reason: expect.stringContaining('Lead Vox') });
    const twins = [{ ...als.tracks[0], name: 'Vox Lead' }, { ...als.tracks[0], name: 'Vox Double' }];
    expect(findTrack(twins, 'vocal')).toMatchObject({ status: 'ambiguous' });
  });
});

function project(dawId: 'ableton' | 'reaper' | 'fl-studio' = 'ableton') {
  const folder = tempDir('wavi-recipe-project-');
  const file = dawId === 'ableton' ? path.join(folder, 'Glass Harbor.als') : dawId === 'reaper' ? path.join(folder, 'Glass Harbor.rpp') : path.join(folder, 'Beat.flp');
  if (dawId === 'ableton') fs.writeFileSync(file, gzipSync(fixture('glass-harbor-mini.als.xml')));
  else if (dawId === 'reaper') fs.writeFileSync(file, fixture('glass-harbor-mini.rpp'));
  else fs.writeFileSync(file, 'FLhd');
  return { folder, file, dawId };
}

function harness(dawId: 'ableton' | 'reaper' | 'fl-studio' = 'ableton', installed: InstalledPluginInventory | null = inventory({ 'FabFilter Pro-Q 3': ['vst3'] })) {
  const { folder, file } = project(dawId);
  const inbox = tempDir('wavi-recipe-inbox-');
  const recipes = createRecipeService({
    project: (id) => id === 'glass' ? { name: 'Glass Harbor', projectFilePath: file, dawId } : null,
    inboxFolder: inbox,
    installedPlugins: async () => installed,
    now: () => new Date(createdAt),
  });
  const session = vi.fn(() => 'session' as string | null);
  const clock = vi.fn(() => 0);
  const execute = createAgentCommandExecutor({ session, now: clock, versions: () => [], files: () => [], package: async () => null, recipes,
    project: (id) => id === 'glass' ? { name: 'Glass Harbor', source: file } : null });
  return { folder, inbox, file, recipes, session, clock, execute };
}

describe('export_plugin_recipe', () => {
  it('previews without writing, writes only with the approval token, and verifies the file before the receipt', async () => {
    const { folder, execute } = harness();
    const preview = await execute('export_plugin_recipe', { projectId: 'glass', track: 'vocal' });
    expect(preview).toMatchObject({ status: 'preview', approval: { summary: expect.stringContaining('Lead Vox.wavi-recipe.json') } });
    expect(preview.status === 'preview' && preview.approval.summary).toContain('No plugin binaries, presets, license data or file paths');
    expect(fs.readdirSync(folder).filter((name) => name.endsWith('.wavi-recipe.json'))).toEqual([]);
    const token = preview.status === 'preview' ? preview.approval.token : '';

    const done = await execute('export_plugin_recipe', { projectId: 'glass', approvalToken: token });
    expect(done).toMatchObject({ status: 'verified', receipt: { tool: 'export_plugin_recipe', filePath: path.join(folder, 'Lead Vox.wavi-recipe.json') } });
    const bytes = fs.readFileSync(path.join(folder, 'Lead Vox.wavi-recipe.json'));
    const hash = (await import('node:crypto')).createHash('sha256').update(bytes).digest('hex');
    expect(done.status === 'verified' && done.receipt.evidence).toEqual(['Lead Vox.wavi-recipe.json', `sha256:${hash}`]);
    expect(validatePluginRecipe(JSON.parse(bytes.toString('utf8')))).toMatchObject({ ok: true });

    // Single use.
    expect(await execute('export_plugin_recipe', { projectId: 'glass', approvalToken: token })).toMatchObject({ status: 'expired' });
    // A second export picks a new name instead of overwriting.
    const again = await execute('export_plugin_recipe', { projectId: 'glass', track: 'Lead Vox' });
    expect(again).toMatchObject({ status: 'preview', approval: { summary: expect.stringContaining('Lead Vox 2.wavi-recipe.json') } });
  });

  it('refuses forged, expired, cross-project and cross-session tokens', async () => {
    const { folder, execute, session, clock } = harness();
    expect(await execute('export_plugin_recipe', { projectId: 'glass', approvalToken: 'forged-token' })).toMatchObject({ status: 'expired' });
    const preview = await execute('export_plugin_recipe', { projectId: 'glass', track: 'vocal' });
    const token = preview.status === 'preview' ? preview.approval.token : '';
    expect(await execute('prepare_fl_studio_package', { projectId: 'glass', approvalToken: token })).toMatchObject({ status: 'denied' });
    session.mockReturnValue('other-session');
    expect(await execute('export_plugin_recipe', { projectId: 'glass', approvalToken: token })).toMatchObject({ status: 'denied' });
    session.mockReturnValue('session');
    const fresh = await execute('export_plugin_recipe', { projectId: 'glass', track: 'vocal' });
    clock.mockReturnValue(121_000);
    expect(await execute('export_plugin_recipe', { projectId: 'glass', approvalToken: fresh.status === 'preview' ? fresh.approval.token : '' }))
      .toMatchObject({ status: 'expired' });
    expect(fs.readdirSync(folder).filter((name) => name.endsWith('.wavi-recipe.json'))).toEqual([]);
  });

  it('refuses to write when the chain changed since the preview, or the file appeared', async () => {
    const { folder, file, execute } = harness();
    const preview = await execute('export_plugin_recipe', { projectId: 'glass', track: 'vocal' });
    fs.writeFileSync(file, gzipSync(fixture('glass-harbor-mini.als.xml').replace('Compressor2 Id="6"><On><LomId Value="0" /><Manual Value="false"', 'Compressor2 Id="6"><On><LomId Value="0" /><Manual Value="true"')));
    expect(await execute('export_plugin_recipe', { projectId: 'glass', approvalToken: preview.status === 'preview' ? preview.approval.token : '' }))
      .toMatchObject({ status: 'denied', reason: expect.stringContaining('changed since the preview') });

    const second = await execute('export_plugin_recipe', { projectId: 'glass', track: 'vocal' });
    fs.writeFileSync(path.join(folder, 'Lead Vox.wavi-recipe.json'), 'not mine');
    expect(await execute('export_plugin_recipe', { projectId: 'glass', approvalToken: second.status === 'preview' ? second.approval.token : '' }))
      .toMatchObject({ status: 'failed', reason: expect.stringContaining('Nothing was overwritten') });
    expect(fs.readFileSync(path.join(folder, 'Lead Vox.wavi-recipe.json'), 'utf8')).toBe('not mine');
  });

  it('says plainly which projects it cannot read and which tracks have nothing to export', async () => {
    expect(await harness('fl-studio').execute('export_plugin_recipe', { projectId: 'glass', track: 'vocal' }))
      .toMatchObject({ status: 'unsupported', reason: expect.stringContaining('Ableton Live and REAPER') });
    const { file, execute } = harness();
    fs.writeFileSync(file, gzipSync(fixture('glass-harbor-mini.als.xml').replace(/<ReturnTrack[\s\S]*<\/ReturnTrack>/, '<ReturnTrack Id="11"><Name><EffectiveName Value="Empty" /></Name></ReturnTrack>')));
    expect(await execute('export_plugin_recipe', { projectId: 'glass', track: 'Empty' })).toMatchObject({ status: 'not_found', reason: expect.stringContaining('nothing to export') });
    expect(await execute('export_plugin_recipe', { projectId: 'glass', track: 'strings' })).toMatchObject({ status: 'not_found' });
  });
});

describe('check_plugin_recipe', () => {
  it('resolves a recipe file from the project folder or the inbox, read-only', async () => {
    const { folder, inbox, execute } = harness('reaper', inventory({ 'Pro-Q 3': ['vst3'] }));
    const recipe = leadVoxAls();
    fs.writeFileSync(path.join(folder, 'Lead Vox.wavi-recipe.json'), serializeRecipe(recipe));
    fs.writeFileSync(path.join(inbox, 'From Maya.wavi-recipe.json'), serializeRecipe(recipe));
    const before = fs.readdirSync(folder);
    const checked = await execute('check_plugin_recipe', { projectId: 'glass', path: 'Lead Vox.wavi-recipe.json', targetDaw: 'reaper' });
    expect(checked).toMatchObject({ status: 'verified', receipt: { evidence: ['Lead Vox.wavi-recipe.json', 'target:reaper', '1:daw_native_not_portable', '2:installed', '3:daw_native_not_portable'] } });
    expect(checked.status === 'verified' && checked.receipt.summary).toContain(SUBSTITUTE_LABEL);
    expect(await execute('check_plugin_recipe', { projectId: 'glass', path: 'inbox/From Maya.wavi-recipe.json', targetDaw: 'fl-studio' }))
      .toMatchObject({ status: 'verified', receipt: { evidence: expect.arrayContaining(['target:fl-studio', '2:installed']) } });
    expect(await execute('check_plugin_recipe', { projectId: 'glass', path: path.join(inbox, 'From Maya.wavi-recipe.json'), targetDaw: 'logic' }))
      .toMatchObject({ status: 'verified', receipt: { evidence: expect.arrayContaining(['2:installed_other_format']) } });
    expect(await execute('check_plugin_recipe', { projectId: 'glass', track: 'vocal', targetDaw: 'ableton' }))
      .toMatchObject({ status: 'verified', receipt: { evidence: ['track:Lead Vox', 'target:ableton', '1:installed', '2:daw_native_not_portable'] } });
    expect(await execute('check_plugin_recipe', { projectId: 'glass', track: 'vocal', targetDaw: 'bitwig' })).toMatchObject({ status: 'not_found' });
    expect(fs.readdirSync(folder)).toEqual(before);
  });

  it('validates paths: no traversal, no escape through symlinks, right suffix, size cap', async () => {
    const { folder, inbox, execute } = harness();
    const outside = tempDir('wavi-recipe-outside-');
    fs.writeFileSync(path.join(outside, 'x.wavi-recipe.json'), serializeRecipe(leadVoxAls()));
    fs.symlinkSync(path.join(outside, 'x.wavi-recipe.json'), path.join(folder, 'link.wavi-recipe.json'));
    const check = (requested: string) => execute('check_plugin_recipe', { projectId: 'glass', path: requested, targetDaw: 'reaper' });
    expect(await check('../x.wavi-recipe.json')).toMatchObject({ status: 'denied' });
    expect(await check('inbox/../../x.wavi-recipe.json')).toMatchObject({ status: 'denied' });
    expect(await check(path.join(outside, 'x.wavi-recipe.json'))).toMatchObject({ status: 'denied' });
    expect(await check('link.wavi-recipe.json')).toMatchObject({ status: 'denied' });
    expect(await check('Glass Harbor.als')).toMatchObject({ status: 'denied' });
    expect(await check('nope.wavi-recipe.json')).toMatchObject({ status: 'not_found' });
    fs.writeFileSync(path.join(inbox, 'big.wavi-recipe.json'), ' '.repeat(300 * 1024));
    expect(await check('inbox/big.wavi-recipe.json')).toMatchObject({ status: 'denied', reason: expect.stringContaining('too large') });
    fs.writeFileSync(path.join(inbox, 'bad.wavi-recipe.json'), '{not json');
    expect(await check('inbox/bad.wavi-recipe.json')).toMatchObject({ status: 'denied', reason: expect.stringContaining('JSON') });
    expect(resolveRecipePath('inbox/a.wavi-recipe.json', folder, null)).toMatchObject({ status: 'unavailable' });
  });

  it('rejects unknown recipe versions as unsupported rather than guessing', async () => {
    const { inbox, execute } = harness();
    fs.writeFileSync(path.join(inbox, 'future.wavi-recipe.json'), JSON.stringify({ ...leadVoxAls(), schema: 'wavi.plugin-recipe/9' }));
    expect(await execute('check_plugin_recipe', { projectId: 'glass', path: 'inbox/future.wavi-recipe.json', targetDaw: 'reaper' }))
      .toMatchObject({ status: 'unsupported', reason: expect.stringContaining('wavi.plugin-recipe/9') });
  });
});
