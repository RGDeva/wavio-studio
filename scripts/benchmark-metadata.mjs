// Original synthesis only. No recordings, DAWs, accounts or provider calls.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { readAudioMetadata } from '../dist-electron/audioMetadata.js';

const web = resolve(process.argv[2] ?? '../wavio');
const requireWeb = createRequire(join(web, 'package.json'));
const { chromium } = requireWeb('playwright');
const { createServer } = requireWeb('vite');
const dir = mkdtempSync(join(tmpdir(), 'wavi-benchmark-'));
const browser = await chromium.connectOverCDP('http://localhost:29229');
const page = await browser.newPage();
const server = await createServer({ root: web, configFile: false, optimizeDeps: { entries: ['src/lib/audioParser.ts'] }, server: { host: '127.0.0.1', hmr: false } });

function render(i) {
  const ext = i < 48 ? 'wav' : i < 60 ? 'aiff' : ['mp3','flac','m4a','ogg'][i-60];
  const name = 'original-' + i + '.' + ext;
  const path = join(dir, name);
  const rate = [16000, 22050, 44100, 48000][i % 4];
  const bpm = [72, 83, 96, 106, 120, 128, 137, 155, 164][i % 9];
  const root = i % 12;
  const minor = Math.floor(i / 12) % 2;
  const key = 'C C# D D# E F F# G G# A A# B'.split(' ')[root] + (minor ? ' minor' : ' major');
  const duration = 6 + i % 3;
  const pcm = Buffer.alloc(duration * rate * 2);
  const notes = [0, minor ? 3 : 4, 7].map(n => 130.8128 * 2 ** ((root + n) / 12 + i % 2));
  for (let frame = 0; frame < rate * duration; frame++) {
    const t = frame / rate;
    const phase = t % (60 / bpm);
    const chord = notes.reduce((v, hz, j) => v + (j ? 0.13 : 0.2) * Math.sin(2*Math.PI*hz*t), 0);
    const kick = 0.5 * Math.exp(-50*phase) * Math.sin(2*Math.PI*60*phase);
    pcm.writeInt16LE(Math.round(32767 * (kick + chord * Math.exp(-2*phase))), 2*frame);
  }
  execFileSync('ffmpeg', ['-loglevel','error','-f','s16le','-ar',String(rate),'-i','pipe:0',
    '-ac',String(1 + i % 2),'-metadata','title=' + name, ...(ext === 'aiff' ? ['-write_id3v2','1'] : []),path], { input: pcm });
  return { name, path, bpm, key, duration };
}

try {
  await server.listen();
  const url = server.resolvedUrls.local[0];
  await page.route('**/*', route => route.request().url().startsWith(url) ? route.continue() : route.abort());
  await page.route(/\/fixtures\/original-\d+\.(wav|mp3|flac|ogg|aiff|m4a)$/, route => {
    const filename = new URL(route.request().url()).pathname.split('/').pop();
    return route.fulfill({ body: readFileSync(join(dir, filename)) });
  });
  await page.goto(url + 'src/lib/audioParser.ts');
  const scores = { studio: [0,0,0,0], web: [0,0,0,0] };
  for (let i = 0; i < 64; i++) {
    const { path, ...label } = render(i);
    const studio = await readAudioMetadata(path);
    const result = await page.evaluate(async name => {
      const { parseAudioFile } = await import('/src/lib/audioParser.ts');
      const response = await fetch('/fixtures/' + name);
      if (!response.ok) throw new Error('Missing fixture ' + name);
      const file = new File([await response.blob()], name);
      const { bpm, key, duration, title } = await parseAudioFile(file);
      return { bpm, key, duration, title };
    }, label.name);
    for (const [app, values] of Object.entries({ studio, web: result })) {
      const key = values.key_note ?? values.key;
      const full = key && /^[A-G]#?m?$/.test(key) ? key.endsWith('m') ? key.slice(0,-1)+' minor' : key+' major' : key;
      const hits = [Math.abs(values.bpm-label.bpm)<=2, full===label.key,
        Math.abs(values.duration-label.duration)<=0.1, (values.facts?.title ?? values.title)===label.name];
      hits.forEach((hit,j) => scores[app][j] += Number(hit));
    }
    console.log(JSON.stringify({ label, studio: { bpm:studio.bpm, key:studio.key_note, duration:studio.duration, title:studio.facts?.title }, web:result }));
  }
  console.log(JSON.stringify(scores));
} finally {
  await page.close();
  await browser.close();
  await server.close();
  rmSync(dir, { recursive:true, force:true });
}
