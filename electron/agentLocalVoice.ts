import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const SAMPLE_RATE = 16_000;

export async function transcribeAgentVoice(input: unknown) {
  if (!(input instanceof Uint8Array) || input.length < 2 || input.length % 2 || input.length > SAMPLE_RATE * 2 * 20) {
    return { reason: 'Record up to 20 seconds, or type your command.' };
  }
  const root = join(homedir(), '.wavi', 'whisper.cpp');
  const binary = process.env.WAVI_WHISPER_BINARY || join(root, 'build', 'bin', 'whisper-cli');
  const model = process.env.WAVI_WHISPER_MODEL || join(root, 'models', 'ggml-base.en.bin');
  if (!isAbsolute(binary) || !isAbsolute(model) || !await Promise.all([
    stat(binary), stat(model), access(binary, constants.X_OK), access(model, constants.R_OK),
  ]).then(([b, m]) => b.isFile() && m.isFile(), () => false)) {
    return { reason: 'Local Whisper is not configured. Set WAVI_WHISPER_BINARY and WAVI_WHISPER_MODEL, or type your command.' };
  }
  try {
    const directory = await mkdtemp(join(tmpdir(), 'wavi-agent-voice-'));
    try {
      const wav = Buffer.alloc(44 + input.length);
      wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4);
      wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
      wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(SAMPLE_RATE, 24);
      wav.writeUInt32LE(SAMPLE_RATE * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
      wav.write('data', 36); wav.writeUInt32LE(input.length, 40); wav.set(input, 44);
      const audio = join(directory, 'input.wav');
      const output = join(directory, 'transcript');
      await writeFile(audio, wav, { mode: 0o600 });
      await run(binary, ['-m', model, '-f', audio, '-l', 'en', '-nt', '-otxt', '-of', output, '-t', '4'],
        { timeout: 35_000, windowsHide: true });
      const transcript = (await readFile(output + '.txt', 'utf8')).trim().replace(/\s+/g, ' ');
      return transcript && transcript.length <= 500 ? { transcript } : { reason: 'No short command was recognized. Try again or type it.' };
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  } catch {
    return { reason: 'Local transcription failed. Check your Whisper setup or type the command.' };
  }
}
