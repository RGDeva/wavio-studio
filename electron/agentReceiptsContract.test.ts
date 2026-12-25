/**
 * The cross-repo receipt contract (docs/continuation/receipt-contract.md). wavi-agent decodes a copy of
 * docs/contracts/agent-receipts.json in StudioReceiptContractTests, so a receipt shape change here has to land in
 * the file, and from there in the companion's copy, or both sides fail.
 *
 * Runs in the forks pool (vitest.config.ts poolMatchGlobs): the generator pins TZ to UTC, which a worker thread can't.
 * The glob there must begin with a double star and a slash, because vitest matches it against the absolute path.
 * Check a change with `TZ=Asia/Kolkata npx vitest run electron/agentReceiptsContract.test.ts` (threads fail outside UTC).
 */
import fs from 'node:fs';
import os from 'node:os';
import { describe, expect, it } from 'vitest';
import { CONTRACT_PATH, FIXTURE_IDS, FIXTURE_ROOT, generateAgentReceipts, type Generated } from '../scripts/agent-receipts.mts';

const REGENERATE = 'npx tsx scripts/agent-receipts.mts';
let generated: Promise<Generated> | null = null;
const generate = () => (generated ??= generateAgentReceipts());

/** Every string in a JSON value, with where it sits. */
function strings(value: unknown, at = '$'): Array<[string, string]> {
  if (typeof value === 'string') return [[at, value]];
  if (Array.isArray(value)) return value.flatMap((item, n) => strings(item, `${at}[${n}]`));
  if (value && typeof value === 'object') return Object.entries(value).flatMap(([key, item]) => [[`${at}.${key}#key`, key] as [string, string], ...strings(item, `${at}.${key}`)]);
  return [];
}

/** First differing lines, so a stale file says what moved rather than only that it moved. */
function lineDiff(expected: string, actual: string, limit = 40): string {
  const a = expected.split('\n'), b = actual.split('\n');
  const out: string[] = [];
  for (let n = 0; n < Math.max(a.length, b.length) && out.length < limit; n++) {
    if (a[n] === b[n]) continue;
    if (a[n] !== undefined) out.push(`line ${n + 1} committed: ${a[n]}`);
    if (b[n] !== undefined) out.push(`line ${n + 1} generated: ${b[n]}`);
  }
  return out.join('\n');
}

describe('agent receipt contract', () => {
  it('docs/contracts/agent-receipts.json matches what Studio answers today', async () => {
    const { json } = await generate();
    const committed = fs.existsSync(CONTRACT_PATH) ? fs.readFileSync(CONTRACT_PATH, 'utf8') : '';
    if (committed !== json) {
      throw new Error(`docs/contracts/agent-receipts.json is stale. Regenerate it with \`${REGENERATE}\`, then copy it to wavi-agent `
        + `(WaviAgentTests/Fixtures/studio-agent-receipts.json) and run its StudioReceiptContractTests.\n${lineDiff(committed, json)}`);
    }
  }, 120_000);

  it('covers every command tool Studio advertises except the ones the companion never calls', async () => {
    const { contract } = await generate();
    const advertised = (contract.capabilities as { tools: Array<{ tool: string }> }).tools.map(tool => tool.tool);
    // Review actions decode as review notes, players or checklists, not command receipts; the session report and
    // recipe export are desktop composer tools the companion has no route for; workflows have their own result.
    const notCommands = new Set(['navigate_to_comment', 'play_latest_mix', 'run_saved_skill', 'show_export_checklist', 'play_section',
      'preview_session_report', 'write_session_report', 'export_plugin_recipe', 'run_workflow']);
    const covered = new Set(contract.receipts.map(receipt => receipt.tool));
    expect(advertised.filter(tool => !notCommands.has(tool) && !covered.has(tool as never))).toEqual([]);
    // Each tool shows at least one answer the companion must read as Studio's own, not as a decode failure.
    for (const tool of covered) expect(contract.receipts.some(receipt => receipt.tool === tool)).toBe(true);
    expect(contract.receipts.map(receipt => receipt.id)).toEqual([...contract.receipts.map(receipt => receipt.id)].sort());
    expect(new Set(contract.receipts.map(receipt => receipt.id)).size).toBe(contract.receipts.length);
  }, 120_000);

  it('holds no machine path, home folder, token or checksum of anything outside the fixture', async () => {
    const { json, contract, fixtureChecksums } = await generate();
    for (const forbidden of [os.homedir(), os.tmpdir(), '/Users/', '/home/', '/private/', '/var/folders/', '/tmp/', 'C:\\']) {
      expect(json.includes(forbidden), forbidden).toBe(false);
    }
    const allowedHashes = new Set(fixtureChecksums);
    const allowedIds = new Set(FIXTURE_IDS);
    for (const [where, text] of strings(contract)) {
      // A path is allowed only under the fixture placeholder.
      for (const match of text.matchAll(/(?:^|[\s“"'(|:])(\/[^\s|,;)”"']+)/g)) {
        expect(match[1].startsWith(`${FIXTURE_ROOT}/`) || match[1] === FIXTURE_ROOT, `${where}: ${match[1]}`).toBe(true);
      }
      for (const hash of text.match(/\b[0-9a-f]{64}\b/gi) ?? []) expect(allowedHashes.has(hash.toLowerCase()), `${where}: ${hash}`).toBe(true);
      for (const id of text.match(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi) ?? []) expect(allowedIds.has(id), `${where}: ${id}`).toBe(true);
      // Bearer-looking secrets: JWTs, API keys, long base64 runs.
      expect(/\beyJ[A-Za-z0-9_-]{10,}|\b(?:sk|pk|ghp|xox[bp])[-_][A-Za-z0-9]{10,}/.test(text), `${where}: ${text.slice(0, 80)}`).toBe(false);
      // Long base64 runs; a sha256 is hex and was checked above.
      for (const run of text.match(/[A-Za-z0-9+/]{40,}={0,2}/g) ?? []) expect(/^[0-9a-f]+$/i.test(run), `${where}: ${run}`).toBe(true);
    }
    // Approval tokens are stand-ins, never the random ones Studio minted while generating.
    const tokens = contract.receipts.flatMap(receipt => [
      (receipt.result as { approval?: { token?: string } }).approval?.token, receipt.arguments.approvalToken].filter(Boolean));
    expect(tokens.length).toBeGreaterThan(0);
    for (const token of tokens) expect(token).toMatch(/^approval-token-\d+$/);
  }, 120_000);

  it('records outcomes that match the statuses Studio advertises for each tool', async () => {
    const { contract } = await generate();
    const statuses = new Map((contract.capabilities as { tools: Array<{ tool: string; resultStatuses: string[] }> }).tools.map(tool => [tool.tool, tool.resultStatuses]));
    for (const receipt of contract.receipts) {
      const status = (receipt.result as { status: string }).status;
      expect(statuses.get(receipt.tool), `${receipt.id}: ${status} not advertised`).toContain(status);
    }
  }, 120_000);
});
