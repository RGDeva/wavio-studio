#!/usr/bin/env node
/**
 * Safe STAGING build wrapper — prevents electron-builder extraMetadata from
 * permanently mutating the source package.json.
 *
 * electron-builder merges `extraMetadata` into the source package.json
 * before packaging.  That mutation is intentional for the asar contents
 * but corrupts the working tree: it adds waviQaDefaults and drops scripts,
 * devDependencies, and the build section.  This wrapper snapshots the file
 * before the build and restores it in a finally block so the repo always
 * ends up with a clean package.json regardless of build success or failure.
 */
import { execSync }              from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
import { createHash }            from 'crypto';
import { fileURLToPath }         from 'url';
import path                      from 'path';

const ROOT    = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PKG     = path.join(ROOT, 'package.json');

const original       = readFileSync(PKG, 'utf8');
const originalDigest = createHash('sha256').update(original).digest('hex');

let buildExitCode = 0;

try {
  /*
   * Signing is opt-in through WAVI_SIGN_IDENTITY.
   *
   * The default stays unsigned so this script keeps working on a machine with
   * no certificate. But an unsigned bundle is not merely unverified on macOS --
   * Gatekeeper moves it to the Trash on first launch, which is the failure that
   * made earlier staging builds look like application crashes. Passing a real
   * Apple Development identity produces a bundle that launches on the
   * developer's own machine, which is what a staging build is for.
   *
   * Nothing here weakens Gatekeeper or touches quarantine attributes; it
   * supplies a genuine signature instead of none.
   */
  const identity = process.env.WAVI_SIGN_IDENTITY;
  const signing = identity
    ? `CSC_IDENTITY_AUTO_DISCOVERY=true CSC_NAME="${identity}"`
    : 'CSC_IDENTITY_AUTO_DISCOVERY=false';
  if (!identity) {
    console.warn('[build-staging] UNSIGNED build: macOS will refuse to launch it. '
      + 'Set WAVI_SIGN_IDENTITY to an Apple Development identity to produce a launchable app.');
  }
  execSync(
    `npm run build && ${signing} npx electron-builder --mac dir --arm64 -c electron-builder.staging.json`,
    { stdio: 'inherit', cwd: ROOT },
  );
} catch (err) {
  buildExitCode = err.status ?? 1;
} finally {
  writeFileSync(PKG, original);
  const restoredDigest = createHash('sha256').update(readFileSync(PKG, 'utf8')).digest('hex');
  if (restoredDigest !== originalDigest) {
    console.error('[build-staging] FATAL: package.json could not be restored — check file permissions');
    process.exit(1);
  }
  console.log('[build-staging] package.json restored ✓');
}

process.exit(buildExitCode);
