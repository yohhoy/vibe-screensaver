#!/usr/bin/env node
// 音を鳴らす作品（bolero）の音を WAV に書き出す。曲の回を選ぶか、video-export で撮った動画と同じ範囲（曲の位置と秒数）を選ぶ。
// --base を付けると、変更前の版も同じ回を書き出し、前後をつないだ聴き比べ用の WAV と、差の大きさを出す。
// --video を付けると、書き出した音をその動画に重ねて、音付きの動画を作る。使い方と例は docs/video.md。
//
//   node tools/audio-export.mjs bolero --statements 11,18 [--base HEAD|kept|作品の HTML のパス] [--out 出力先.wav] [--open]
//   node tools/audio-export.mjs bolero --seek 0.97 --seconds 8 [--video 動画.mp4] [--out 出力先.wav] [--open]
//
// 実時間で録音せず、ページの中で OfflineAudioContext に組んで書き出す（音ずれ・取りこぼしが無い）。作品の HTML も作業ツリーも変更しない。
// 依存は Google Chrome と、--base を付けたときの git・tar、--video を付けたときの ffmpeg。
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { KEPT_DIR, ROOT, checkoutBase, connectCdp, launchChrome, run, stopChrome } from './common.mjs';

// ---- 設定 ----
const SOUND_PAGES = ['bolero'];   // 音を鳴らす作品。ページに initAudio(ctx)・newBus・scheduleBar(bar, t0)・BAR_SEC・timeline が要る
const SAMPLE_RATE = 48000;
const TAIL_BARS = 2;              // 最後の回のあとに足す余韻（小節）
const STATEMENT_TAIL_SEC = 1;     // 回を書き出すとき、次の回の頭のあとに足す響きの長さ（秒）
const PRE_BARS = 1;               // --seek で、書き出す範囲の前に組んでおく小節の数（前から鳴っている音の続きと響きを入れ、書き出すときに切り落とす）
const LEAD_SEC = 0.05;            // 組み始める時刻（秒）。0 ちょうどに置いた音が欠けないよう、少し後ろから組んで切り落とす
const GAP_SEC = 1.5;              // 聴き比べ用の WAV で、前と後の間に置く無音（秒）
const SAME_DB = -80;              // 差の RMS が後の音に対してこの値（dB）以下なら「一致」とする。同じ版でも書き出すたびに -100 dB ほどの揺れが出る
const AAC_BITRATE = '192k';       // 音付きの動画の音の質
const MARK = '// ---- 開始 ----';   // この節の前に、書き出しに使う関数をページの外へ出す行を差し込む

const USAGE = `使い方: node tools/audio-export.mjs <作品名> (--statements 11,18 | --seek F --seconds S) [オプション]

書き出す範囲（どちらか 1 つ）:
  --statements N,N  回（1 から数える）。回の旋律の頭から次の回の旋律の頭まで（最後の回は曲の終わりと余韻 ${TAIL_BARS} 小節まで）
  --seek F          曲の位置（0..1。作品の seekPiece と同じ）から、--seconds 秒。video-export に
  --seconds S       --warmup 0 --at "0:seekPiece(F)" --seconds S を渡して撮った動画と、同じ範囲になる
オプション:
  --base 版         比べる版（--statements のみ）。git のコミット、作品の HTML のパス、kept（video-compare --keep で控えた版）のどれか。
                    付けると、前後をつないだ聴き比べ用の WAV（前 → 無音 ${GAP_SEC} 秒 → 後）と差の大きさを出す
  --video PATH      書き出した音をこの動画に重ね、<出力先>.mp4 を作る（--seek のみ）
  --out PATH        出力先（既定 <作品名>-audio.wav）。--statements では回ごとに <出力先>-st11.wav のように名前を付ける
                    （--base では -st11.before.wav・-st11.after.wav・-st11.ab.wav）
  --open            できたものを開く（--base では聴き比べ用の WAV だけ、--video では音付きの動画だけ）
対応する作品: ${SOUND_PAGES.join(', ')}`;

// ---- 外部のコマンド ----
const ffmpeg = (args) => run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args]);

// ---- 引数 ----
function parseOptions() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      statements: { type: 'string' },
      seek: { type: 'string' },
      seconds: { type: 'string' },
      base: { type: 'string' },
      video: { type: 'string' },
      out: { type: 'string' },
      open: { type: 'boolean', default: false },
    },
  });
  if (positionals.length !== 1) throw new Error(USAGE);
  const page = positionals[0];
  if (!SOUND_PAGES.includes(page)) throw new Error(`音を鳴らす作品ではない: ${page}\n${USAGE}`);
  let jobs;
  if (values.statements && values.seek === undefined) {
    const statements = values.statements.split(',').map(Number);
    if (statements.some((n) => !Number.isInteger(n) || n < 1)) throw new Error(`--statements は 1 以上の整数をカンマで並べる: ${values.statements}`);
    if (values.video) throw new Error('--video は --seek と一緒に使う');
    jobs = statements.map((n) => ({ name: `-st${n}`, label: `${n} 回目`, statement: n }));
  } else if (values.seek !== undefined && !values.statements) {
    const seek = Number(values.seek), seconds = Number(values.seconds);
    if (!(seek >= 0 && seek <= 1)) throw new Error(`--seek は 0..1: ${values.seek}`);
    if (!(seconds > 0)) throw new Error('--seek には --seconds（秒）が要る');
    if (values.base) throw new Error('--base は --statements と一緒に使う');
    if (values.video && !existsSync(values.video)) throw new Error(`動画が無い: ${values.video}`);
    jobs = [{ name: '', label: `位置 ${seek} から ${seconds} 秒`, seek, seconds }];
  } else {
    throw new Error(`--statements か --seek のどちらか 1 つを指定する\n${USAGE}`);
  }
  let base = values.base;
  if (base === 'kept') {
    base = path.join(KEPT_DIR, `${page}.html`);
    if (!existsSync(base)) throw new Error(`控えた版が無い。先に video-compare --keep で控える: ${base}`);
  }
  const out = path.resolve(values.out ?? `${page}-audio.wav`).replace(/\.wav$/, '');
  if (values.video && path.resolve(values.video) === `${out}.mp4`) throw new Error(`音付きの動画が元の動画と同じ名前になる。--out を変える: ${out}.mp4`);
  return { page, jobs, base, video: values.video && path.resolve(values.video), out, open: values.open };
}

// ---- 書き出す版を用意する ----
// root の版の作品の HTML に、書き出しに使う関数をページの外へ出す行を差し込み、common.js・common.css と一緒に
// dir の下の新しいフォルダに置く
function preparePage(root, page, dir) {
  dir = mkdtempSync(path.join(dir, 'page-'));
  let html = readFileSync(path.join(root, `${page}.html`), 'utf8');
  if (!html.includes(MARK)) throw new Error(`${page}.html に「${MARK}」の節が無い`);
  html = html.replace(MARK, 'window.__audio = { initAudio, newBus, scheduleBar, BAR_SEC, get timeline() { return timeline; } };\n' + MARK);
  for (const f of ['common.js', 'common.css']) copyFileSync(path.join(root, f), path.join(dir, f));
  const file = path.join(dir, `${page}.html`);
  writeFileSync(file, html);
  return file;
}

// ---- 書き出し ----
// ページの中で、範囲（job）の始まりの位置 p0（小節）と長さを決め、p0 の PRE 小節前から OfflineAudioContext に組んで、
// p0 からの長さだけを 16 ビットのステレオの標本にする。範囲を決める式は、作品の seekPiece と同じ
const RENDER = `async (job) => {
  const { initAudio, newBus, scheduleBar, BAR_SEC, timeline: t } = __audio;
  let p0, end, sec, pre = 0;   // 始まりと終わりの位置（小節）、書き出す長さ（秒）、前に組む小節の数
  if (job.statement) {
    const starts = t.segs.filter((s) => s.kind === 'melody').reduce((a, s) => (a[s.st] ??= s.start, a), []);
    if (job.statement > starts.length) throw new Error('回は ' + starts.length + ' まで');
    p0 = starts[job.statement - 1];
    end = starts[job.statement] ?? t.musicEnd + ${TAIL_BARS};
    sec = (end - p0) * BAR_SEC + ${STATEMENT_TAIL_SEC};
  } else {
    p0 = t.musicStart + job.seek * (t.musicEnd - t.musicStart);
    sec = job.seconds;
    end = p0 + sec / BAR_SEC;
    pre = ${PRE_BARS};
  }
  const b0 = Math.max(0, Math.floor(p0) - pre), skip = ${LEAD_SEC} + (p0 - b0) * BAR_SEC;
  const ctx = new OfflineAudioContext(2, Math.ceil(${SAMPLE_RATE} * (skip + sec)), ${SAMPLE_RATE});
  initAudio(ctx);
  newBus();
  for (let b = b0; b < Math.min(end, t.musicEnd); b++) scheduleBar(b, ${LEAD_SEC} + (b - b0) * BAR_SEC);
  const buf = await ctx.startRendering();
  const from = Math.round(skip * ${SAMPLE_RATE}), n = Math.round(sec * ${SAMPLE_RATE});
  const L = buf.getChannelData(0), R = buf.getChannelData(1), pcm = new Int16Array(n * 2);
  let peak = 0;
  for (let i = 0; i < n; i++) {
    const l = L[from + i] ?? 0, r = R[from + i] ?? 0;
    peak = Math.max(peak, Math.abs(l), Math.abs(r));
    pcm[2 * i] = Math.max(-1, Math.min(1, l)) * 32767;
    pcm[2 * i + 1] = Math.max(-1, Math.min(1, r)) * 32767;
  }
  const u8 = new Uint8Array(pcm.buffer);
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000));
  return { b64: btoa(s), peak, bars: end - p0 };
}`;

// ページを開き、範囲ごとに組んだ音を返す
async function render(file, jobs) {
  const { chrome, wsUrl } = await launchChrome('audio-export');
  try {
    const list = await (await fetch(`http://${new URL(wsUrl).host}/json/list`)).json();
    const cdp = await connectCdp(list.find((t) => t.type === 'page').webSocketDebuggerUrl);
    await cdp.send('Runtime.enable');
    await cdp.send('Page.navigate', { url: `file://${file}` });
    const evaluate = async (expression) => {
      const r = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(`ページ: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
      return r.result.value;
    };
    for (let i = 0; !(await evaluate('!!window.__audio')); i++) {
      if (cdp.errors.length) throw new Error(`ページ: ${cdp.errors[0]}`);
      if (i > 150) throw new Error('ページが読み込めない（30 秒）');
      await new Promise((r) => setTimeout(r, 200));
    }
    const results = [];
    for (const job of jobs) {
      const { b64, peak, bars } = await evaluate(`(${RENDER})(${JSON.stringify(job)})`);
      results.push({ ...job, pcm: Buffer.from(b64, 'base64'), peak, bars });
    }
    return results;
  } finally {
    await stopChrome(chrome);
  }
}

// ---- WAV ----
function writeWav(file, pcm) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(2, 22); h.writeUInt32LE(SAMPLE_RATE, 24);
  h.writeUInt32LE(SAMPLE_RATE * 4, 28); h.writeUInt16LE(4, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  writeFileSync(file, Buffer.concat([h, pcm]));
}

// 標本の 2 乗平均の平方根（16 ビットの整数のまま）
function rms(pcm) {
  let sum = 0;
  for (let i = 0; i < pcm.length; i += 2) sum += pcm.readInt16LE(i) ** 2;
  return Math.sqrt(sum / (pcm.length / 2));
}
const dB = (x) => (20 * Math.log10(x)).toFixed(1);

// 前後の差。max は標本の差の最大、ratio は差の RMS の、後の音の RMS に対する比
function difference(a, b) {
  const len = Math.min(a.length, b.length);
  let max = 0, sum = 0;
  for (let i = 0; i < len; i += 2) {
    const d = a.readInt16LE(i) - b.readInt16LE(i);
    max = Math.max(max, Math.abs(d));
    sum += d * d;
  }
  return { max, ratio: Math.sqrt(sum / (len / 2)) / rms(b), sameLength: a.length === b.length };
}

const level = (r) => `最大 ${r.peak.toFixed(3)}${r.peak > 1 ? '（警告: 1 を超え、WAV では頭が切れる）' : ''}・RMS ${dB(rms(r.pcm) / 32767)} dB`;
const title = (r) => r.statement ? `${r.label}（${r.bars} 小節）` : r.label;

// ---- 本体 ----
async function main() {
  const options = parseOptions();
  const { page, jobs, base, video, out } = options;
  const dir = mkdtempSync(path.join(tmpdir(), 'audio-export-'));
  const opened = [];
  try {
    const after = await render(preparePage(ROOT, page, dir), jobs);
    if (!base) {
      for (const r of after) {
        const file = `${out}${r.name}.wav`;
        writeWav(file, r.pcm);
        console.log(`${title(r)}: ${level(r)}\n  ${file}`);
        if (video) {
          // 動画はそのまま写し、音だけを AAC にして重ねる。長さは短いほうに揃える
          await ffmpeg(['-i', video, '-i', file, '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac', '-b:a', AAC_BITRATE, '-shortest', `${out}.mp4`]);
          console.log(`  音付きの動画: ${out}.mp4`);
          opened.push(`${out}.mp4`);
        } else {
          opened.push(file);
        }
      }
    } else {
      const root = await checkoutBase(base, page, dir);
      const before = await render(preparePage(root, page, dir), jobs);
      const gap = Buffer.alloc(Math.round(GAP_SEC * SAMPLE_RATE) * 4);
      for (const [i, a] of after.entries()) {
        const b = before[i];
        const name = `${out}${a.name}`;
        writeWav(`${name}.before.wav`, b.pcm);
        writeWav(`${name}.after.wav`, a.pcm);
        writeWav(`${name}.ab.wav`, Buffer.concat([b.pcm, gap, a.pcm]));
        opened.push(`${name}.ab.wav`);
        const d = difference(b.pcm, a.pcm);
        const verdict = 20 * Math.log10(d.ratio) <= SAME_DB && d.sameLength ? '一致'
          : `違う（差の RMS は後の音の ${dB(d.ratio)} dB、標本の差の最大 ${d.max}${d.sameLength ? '' : '、長さも違う'}）`;
        console.log(`${title(a)}: ${verdict}\n  前: ${level(b)}\n  後: ${level(a)}\n  聴き比べ（前 → 無音 ${GAP_SEC} 秒 → 後）: ${name}.ab.wav`);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  if (options.open) await run('open', opened);
}

main().catch((e) => { console.error(`Error: ${e.message}`); process.exit(1); });
