#!/usr/bin/env node
/**
 * Live validation against a real Ableton installation.
 *
 * Runs the Phase 3 action set against Live and prints what Live actually
 * reported at each step. It is deliberately a separate script rather than a
 * test: a unit test can only prove we speak the protocol we think we speak,
 * and the thing worth knowing is whether Live moves.
 *
 * It is read-mostly and reversible: the only state it changes is transport and
 * one track's volume, and it restores the original volume at the end. It never
 * opens, saves or modifies a project file.
 *
 * Prerequisite — a one-time step inside Live that cannot be automated from
 * here: Settings → Link/Tempo/MIDI → Control Surface → AbletonMCP.
 *
 * Usage: node scripts/validate-ableton.mjs [trackIndex]
 */
import net from 'net';

const PORT = 9877;
const HOST = '127.0.0.1';
const trackIndex = Number(process.argv[2] ?? 0);

function send(command, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    const s = new net.Socket();
    let buf = '';
    let settled = false;
    const finish = (fn) => { if (settled) return; settled = true; try { s.destroy(); } catch {} fn(); };
    s.setTimeout(timeoutMs);
    s.once('timeout', () => finish(() => reject(new Error('timeout'))));
    s.once('error', (e) => finish(() => reject(e)));
    s.on('data', (c) => {
      buf += c.toString('utf8');
      try { const p = JSON.parse(buf); finish(() => resolve(p)); } catch { /* keep reading */ }
    });
    s.once('close', () => {
      if (settled) return;
      try { finish(() => resolve(JSON.parse(buf))); } catch { finish(() => reject(new Error('incomplete reply'))); }
    });
    s.connect(PORT, HOST, () => s.write(JSON.stringify(command)));
  });
}

const results = [];
function record(step, ok, detail) {
  results.push({ step, ok, detail });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${step}: ${detail}`);
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  console.log(`validate-ableton: ${HOST}:${PORT}\n`);

  // 0. Reachability — a clear message beats a stack trace.
  try {
    await send({ type: 'get_session_info' }, 2500);
  } catch {
    console.error('BLOCKED: Ableton Live is not reachable on 127.0.0.1:9877.');
    console.error('  1. Start Ableton Live.');
    console.error('  2. Settings → Link/Tempo/MIDI → Control Surface → AbletonMCP.');
    console.error('  3. Re-run this script.');
    console.error('\nRESULT: NOT RUN — no live evidence produced.');
    process.exit(2);
  }

  // 1. Read session state.
  const before = await send({ type: 'get_session_info' });
  if (before.status !== 'success') { record('session.read', false, JSON.stringify(before).slice(0, 160)); process.exit(1); }
  const s0 = before.result ?? {};
  record('session.read', true, `tempo=${s0.tempo} playing=${s0.is_playing} loop=${s0.loop} tracks=${s0.track_count ?? s0.tracks?.length ?? '?'}`);

  // 2. Track name, so volume is set on a track we can name in the report.
  const t0 = await send({ type: 'get_track_info', params: { track_index: trackIndex } });
  if (t0.status !== 'success') { record('track.read', false, JSON.stringify(t0).slice(0, 160)); process.exit(1); }
  const originalVolume = t0.result?.volume;
  record('track.read', true, `track ${trackIndex} "${t0.result?.name}" volume=${originalVolume}`);

  // 3. Transport.
  const play = await send({ type: 'start_playback' });
  await wait(800);
  const during = await send({ type: 'get_session_info' });
  record('transport.play', play.status === 'success' && during.result?.is_playing === true,
    `is_playing=${during.result?.is_playing}`);

  const stop = await send({ type: 'stop_playback' });
  await wait(500);
  const after = await send({ type: 'get_session_info' });
  record('transport.stop', stop.status === 'success' && after.result?.is_playing === false,
    `is_playing=${after.result?.is_playing}`);

  // 4. Volume, then restore it.
  const target = Math.min(0.9, Math.max(0.1, Number(originalVolume ?? 0.85) * 0.5));
  const setRes = await send({ type: 'set_track_mixer', params: { track_index: trackIndex, volume: target } });
  await wait(400);
  const t1 = await send({ type: 'get_track_info', params: { track_index: trackIndex } });
  const moved = Math.abs(Number(t1.result?.volume) - target) < 0.02;
  record('track.volume.set', setRes.status === 'success' && moved,
    `requested=${target.toFixed(3)} observed=${t1.result?.volume}`);

  if (typeof originalVolume === 'number') {
    await send({ type: 'set_track_mixer', params: { track_index: trackIndex, volume: originalVolume } });
    const t2 = await send({ type: 'get_track_info', params: { track_index: trackIndex } });
    record('volume.restored', Math.abs(Number(t2.result?.volume) - originalVolume) < 0.02,
      `back to ${t2.result?.volume}`);
  }

  const failed = results.filter((r) => !r.ok);
  console.log('');
  console.log(failed.length ? `RESULT: FAIL — ${failed.length} step(s) failed.` : 'RESULT: PASS — all steps verified against a running Ableton.');
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => { console.error('RESULT: ERROR —', e?.message ?? e); process.exit(1); });
