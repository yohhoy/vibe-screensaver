#!/usr/bin/env node
// 音を鳴らす作品（bolero・leakykit）の音を WAV に書き出す。曲の回・巡を選ぶか、video-export で撮った動画と同じ範囲（曲の位置と秒数）を選ぶ。
// --base を付けると、変更前の版も同じ回・巡を書き出し、前後をつないだ聴き比べ用の WAV と、差の大きさを出す。
// --video を付けると、書き出した音をその動画に重ねて、音付きの動画を作る。使い方と例は docs/video.md。
// --speaker を付けると、スマホなどのスピーカーの特性を掛けてから書き出す（特性は docs/speaker-response.md）。
//
//   node tools/audio-export.mjs bolero --statements 11,18 [--base HEAD|kept|作品の HTML のパス] [--out 出力先.wav] [--open]
//   node tools/audio-export.mjs bolero --seek 0.97 --seconds 8 [--video 動画.mp4] [--out 出力先.wav] [--open]
//   node tools/audio-export.mjs leakykit --statements 1,2 [--scene Waltz] [--bpm 100] [--base kept|作品の HTML のパス] [--out 出力先.wav] [--open]
//   node tools/audio-export.mjs leakykit --seek 0.5 --seconds 20 [--scene Waltz] [--bpm 100] [--video 動画.mp4] [--out 出力先.wav] [--open]
//
// 実時間で録音せず、ページの中で OfflineAudioContext に組んで書き出す（音ずれ・取りこぼしが無い）。作品の HTML も作業ツリーも変更しない。
// 依存は Google Chrome と、--base を付けたときの git・tar、--video・--speaker を付けたときの ffmpeg。
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { KEPT_DIR, ROOT, SEEDED_RANDOM, checkoutBase, connectCdp, launchChrome, run, stopChrome } from './common.mjs';

// ---- 設定 ----
const SAMPLE_RATE = 48000;
const TAIL_BARS = 2;              // 最後の回のあとに足す余韻（小節）
const RANGE_TAIL_SEC = 1;         // 回・巡を書き出すとき、終わりのあとに足す響きの長さ（秒）
const PRE_BARS = 1;               // --seek と、leakykit の --statements で、書き出す範囲の前に組んでおく小節の数（前から鳴っている音の続きと響きを入れ、書き出すときに切り落とす）
const LEAD_SEC = 0.05;            // 組み始める時刻（秒）。0 ちょうどに置いた音が欠けないよう、少し後ろから組んで切り落とす
const GAP_SEC = 1.5;              // 聴き比べ用の WAV で、前と後の間に置く無音（秒）
const SAME_DB = -80;              // 差の RMS が後の音に対してこの値（dB）以下なら「一致」とする。同じ版でも書き出すたびに -100 dB ほどの揺れが出る
const AAC_BITRATE = '192k';       // 音付きの動画の音の質
const MARK = '// ---- 開始 ----';   // この節の前に、書き出しに使う関数をページの外へ出す行を差し込む
const SPEAKER_DELAY = 0.05;       // スピーカーの特性を掛ける FIR の遅れ（秒）。長いほど低い周波数まで細かく合う（0.05 で 20Hz ほど）

// スピーカーの特性 [周波数 Hz, 大きさ dB（1kHz で 0）]。間は直線で補う。値と出典は docs/speaker-response.md（変えたら揃える）
const SPEAKERS = {
  pixel9: [[20, -60], [63, -40], [100, -26], [125, -21], [160, -6.4], [200, -10.6], [250, -13.4], [315, -13.1], [400, -9.1], [500, -4.2],
    [630, -7], [800, -2.5], [1000, 0], [1250, -1.5], [1600, -5.2], [2000, -3.5], [2500, -5.8], [3150, -1], [4000, 3.8], [5000, 4.5],
    [6300, 2.9], [8000, -2.2], [10000, -1.7], [12500, 2], [16000, -5.7], [24000, -5.7]],
};

// 音を鳴らす作品。どの式もページの中で実行する
//   unit: --statements で選ぶ区切りの呼び名
//   unused: この作品では使えない引数
//   expose: 作品から外（window.__audio）へ出すもの
//   ready: 書き出せるようになったか
//   plan: 範囲（job）から、書き出す長さ sec（秒）、組み始めから範囲の始まりまでの時間 skip（秒）、小節の数 bars、
//         OfflineAudioContext に音を組む関数 play(ctx) を決める
const SOUND_PAGES = {
  bolero: {
    unit: '回',
    unused: ['bpm', 'scene'],
    expose: '{ initAudio, newBus, scheduleBar, BAR_SEC, get timeline() { return timeline; } }',
    ready: '!!window.__audio',
    // 範囲を決める式は、作品の seekPiece と同じ
    plan: `(job) => {
      const { initAudio, newBus, scheduleBar, BAR_SEC, timeline: t } = __audio;
      let p0, end, sec, pre = 0;   // 始まりと終わりの位置（小節）、書き出す長さ（秒）、前に組む小節の数
      if (job.statement) {
        const starts = t.segs.filter((s) => s.kind === 'melody').reduce((a, s) => (a[s.st] ??= s.start, a), []);
        if (job.statement > starts.length) throw new Error('回は ' + starts.length + ' まで');
        p0 = starts[job.statement - 1];
        end = starts[job.statement] ?? t.musicEnd + ${TAIL_BARS};
        sec = (end - p0) * BAR_SEC + ${RANGE_TAIL_SEC};
      } else {
        if (!(job.seek >= 0 && job.seek <= 1)) throw new Error('--seek は 0..1');
        p0 = t.musicStart + job.seek * (t.musicEnd - t.musicStart);
        sec = job.seconds;
        end = p0 + sec / BAR_SEC;
        pre = ${PRE_BARS};
      }
      const b0 = Math.max(0, Math.floor(p0) - pre);
      const play = (ctx) => {
        initAudio(ctx);
        newBus();
        for (let b = b0; b < Math.min(end, t.musicEnd); b++) scheduleBar(b, ${LEAD_SEC} + (b - b0) * BAR_SEC);
      };
      return { sec, skip: ${LEAD_SEC} + (p0 - b0) * BAR_SEC, bars: end - p0, play };
    }`,
  },
  leakykit: {
    unit: '巡',
    unused: [],
    expose: `{ initAudio, scheduleStep, playingParts, setScene, setBpm, stepSec, fadeIn, rng, sounds, cycles, SCENES, VARIATIONS, RAIN, BPM_RANGE,
      get audio() { return audio; }, get rainBuffer() { return rainBuffer; },
      get seekSong() { return seekSong; } }`,   // seekSong は --seek のときだけ使う（無い古い版とも --statements で比べられるよう、使うときに参照する）
    ready: '!!window.__audio?.rainBuffer && [...__audio.sounds.values()].every((list) => list.length === __audio.VARIATIONS)',
    // --seek の範囲は、作品の seekSong と同じ。曲の頭の前の助走では、作品と同じく滴と雨の音を大きくしていく
    plan: `(job) => {
      const a = __audio, index = job.scene ? a.SCENES.findIndex((s) => s.name.toLowerCase() === job.scene.toLowerCase()) : 0;
      if (index < 0) throw new Error('--scene は ' + a.SCENES.map((s) => s.name).join('・') + ' のどれか');
      a.setScene(index);
      const { bar, cycle, lead, bpm } = a.SCENES[index], min = bpm - a.BPM_RANGE, max = bpm + a.BPM_RANGE;
      if (job.bpm && !(job.bpm >= min && job.bpm <= max)) throw new Error('--bpm は ' + min + '〜' + max);
      if (job.bpm) a.setBpm(job.bpm);
      const stepSec = a.stepSec();
      let p0, end, sec;   // 始まりと終わりの位置（16 分音符）、書き出す長さ（秒）
      if (job.statement) {
        p0 = (job.statement - 1) * cycle;
        end = p0 + cycle;
        sec = cycle * stepSec + ${RANGE_TAIL_SEC};
      } else {
        p0 = Math.max(-lead, job.seek * cycle);
        sec = job.seconds;
        end = p0 + sec / stepSec;
      }
      const s0 = Math.max(-lead, Math.floor(p0) - ${PRE_BARS} * bar);
      const play = (ctx) => {
        // 途中で休む役と 1 滴ごとの揺れを種の最初から引き直し、同じ範囲がいつも同じ演奏になるようにする
        __reseedRandom();
        a.rng.reseed();
        if (job.statement) a.cycles.length = 0;
        else a.seekSong(job.seek);   // 休む役を、作品で飛んだときと同じ選び方にする
        a.playingParts(Math.max(0, end));
        a.initAudio(ctx);
        const rain = a.audio.rain.gain;
        if (s0 < 0) {
          const curve = Float32Array.from({ length: 1 - s0 }, (_, i) => a.RAIN.gain * a.fadeIn(s0 + i));
          rain.setValueCurveAtTime(curve, ${LEAD_SEC}, -s0 * stepSec);
        } else {
          rain.value = a.RAIN.gain;
        }
        for (let s = s0; s < end; s++) a.scheduleStep(s, ${LEAD_SEC} + (s - s0) * stepSec);
      };
      return { sec, skip: ${LEAD_SEC} + (p0 - s0) * stepSec, bars: (end - p0) / bar, play };
    }`,
  },
};

const USAGE = `使い方: node tools/audio-export.mjs bolero (--statements 11,18 | --seek F --seconds S) [オプション]
        node tools/audio-export.mjs leakykit (--statements 1,2 | --seek F --seconds S) [--scene 名前] [--bpm N] [オプション]

書き出す範囲（--statements か --seek のどちらか 1 つ）:
  --statements N,N  曲の区切りの番号（1 から数える）
                    bolero は回。回の旋律の頭から次の回の旋律の頭まで（最後の回は曲の終わりと余韻 ${TAIL_BARS} 小節まで）
                    leakykit は巡（曲の一回り）
  --seek F          曲の位置 F から、--seconds 秒。video-export に --warmup 0 --at "0:<関数>(F)" --seconds S を
  --seconds S       渡して撮った動画と、同じ範囲になる。関数は bolero が seekPiece、leakykit が seekSong
                    bolero の F は曲の中の割合（0..1）。leakykit の F は巡（0 で曲の頭、1.5 で 2 巡目の半ば。負なら曲の頭の前の助走から）
  --scene 名前      leakykit のシーン（曲）。既定は最初のシーン
  --bpm N           leakykit の強度（四分音符の BPM）。既定はその曲の最初の強度
オプション:
  --base 版         比べる版（--statements のみ）。git のコミット、作品の HTML のパス、kept（video-compare --keep で控えた版）のどれか。
                    付けると、前後をつないだ聴き比べ用の WAV（前 → 無音 ${GAP_SEC} 秒 → 後）と差の大きさを出す
  --video PATH      書き出した音をこの動画に重ね、<出力先>.mp4 を作る（--seek のみ）
  --speaker 名前    スピーカーの特性を掛けてから書き出す（--base では前後とも）。${Object.keys(SPEAKERS).join('・')}（docs/speaker-response.md）
  --out PATH        出力先（既定 <作品名>-audio.wav）。--statements では回・巡ごとに <出力先>-st11.wav のように名前を付ける
                    （--base では -st11.before.wav・-st11.after.wav・-st11.ab.wav）
  --open            できたものを開く（--base では聴き比べ用の WAV だけ、--video では音付きの動画だけ）
対応する作品: ${Object.keys(SOUND_PAGES).join(', ')}`;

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
      scene: { type: 'string' },
      bpm: { type: 'string' },
      base: { type: 'string' },
      video: { type: 'string' },
      speaker: { type: 'string' },
      out: { type: 'string' },
      open: { type: 'boolean', default: false },
    },
  });
  if (positionals.length !== 1) throw new Error(USAGE);
  const page = positionals[0];
  if (!Object.hasOwn(SOUND_PAGES, page)) throw new Error(`音を鳴らす作品ではない: ${page}\n${USAGE}`);
  const { unit, unused } = SOUND_PAGES[page];
  for (const name of unused) if (values[name] !== undefined) throw new Error(`${page} では --${name} を使えない\n${USAGE}`);
  const bpm = values.bpm === undefined ? undefined : Number(values.bpm);
  if (bpm !== undefined && !(bpm > 0)) throw new Error(`--bpm は正の数 1 つ: ${values.bpm}`);
  let jobs;
  if (values.statements && values.seek === undefined) {
    const statements = values.statements.split(',').map(Number);
    if (statements.some((n) => !Number.isInteger(n) || n < 1)) throw new Error(`--statements は 1 以上の整数をカンマで並べる: ${values.statements}`);
    if (values.video) throw new Error('--video は --seek と一緒に使う');
    jobs = statements.map((n) => ({ name: `-st${n}`, label: `${values.scene ? `${values.scene} ` : ''}${n} ${unit}目${bpm ? `・BPM ${bpm}` : ''}`, statement: n, scene: values.scene, bpm }));
  } else if (values.seek !== undefined && !values.statements) {
    const seek = Number(values.seek), seconds = Number(values.seconds);
    if (!Number.isFinite(seek)) throw new Error(`--seek は数 1 つ: ${values.seek}`);
    if (!(seconds > 0)) throw new Error('--seek には --seconds（秒）が要る');
    if (values.base) throw new Error('--base は --statements と一緒に使う');
    if (values.video && !existsSync(values.video)) throw new Error(`動画が無い: ${values.video}`);
    jobs = [{ name: '', label: `${values.scene ? `${values.scene} ` : ''}位置 ${seek} から ${seconds} 秒${bpm ? `・BPM ${bpm}` : ''}`, seek, seconds, scene: values.scene, bpm }];
  } else {
    throw new Error(`--statements か --seek のどちらか 1 つを指定する\n${USAGE}`);
  }
  let base = values.base;
  if (base === 'kept') {
    base = path.join(KEPT_DIR, `${page}.html`);
    if (!existsSync(base)) throw new Error(`控えた版が無い。先に video-compare --keep で控える: ${base}`);
  }
  if (values.speaker !== undefined && !Object.hasOwn(SPEAKERS, values.speaker)) throw new Error(`--speaker は ${Object.keys(SPEAKERS).join('・')} のどれか`);
  const out = path.resolve(values.out ?? `${page}-audio.wav`).replace(/\.wav$/, '');
  if (values.video && path.resolve(values.video) === `${out}.mp4`) throw new Error(`音付きの動画が元の動画と同じ名前になる。--out を変える: ${out}.mp4`);
  return { page, jobs, base, video: values.video && path.resolve(values.video), speaker: values.speaker, out, open: values.open };
}

// ---- 書き出す版を用意する ----
// 作品のスクリプトより先に実行し、同じ版からはいつも同じ音ができるようにする。Date.now は、sideRandom の最初の種になる
const PRELUDE = `<script>
(() => {
${SEEDED_RANDOM}
  Date.now = () => 0;
  window.__reseedRandom = reseedRandom;
})();
</script>`;

// root の版の作品の HTML に、乱数を固定する処理と、書き出しに使う関数をページの外へ出す行を差し込み、common.js・common.css と一緒に
// dir の下の新しいフォルダに置く
function preparePage(root, page, dir) {
  dir = mkdtempSync(path.join(dir, 'page-'));
  let html = readFileSync(path.join(root, `${page}.html`), 'utf8');
  if (!html.includes(MARK)) throw new Error(`${page}.html に「${MARK}」の節が無い`);
  if (!/<body[^>]*>/.test(html)) throw new Error(`${page}.html に <body> が無い`);
  html = html.replace(/<body[^>]*>/, (tag) => `${tag}\n${PRELUDE}`)
    .replace(MARK, () => `window.__audio = ${SOUND_PAGES[page].expose};\n${MARK}`);
  for (const f of ['common.js', 'common.css']) copyFileSync(path.join(root, f), path.join(dir, f));
  const file = path.join(dir, `${page}.html`);
  writeFileSync(file, html);
  return file;
}

// ---- 書き出し ----
// ページの中で、範囲（job）を少し前から OfflineAudioContext に組み、範囲の長さだけを 16 ビットのステレオの標本にする
const RENDER = `async (job, plan) => {
  const { sec, skip, bars, play } = plan(job);
  const ctx = new OfflineAudioContext(2, Math.ceil(${SAMPLE_RATE} * (skip + sec)), ${SAMPLE_RATE});
  play(ctx);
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
  return { b64: btoa(s), peak, bars };
}`;

// ページを開き、範囲ごとに組んだ音を返す
async function render(file, page, jobs) {
  const { ready, plan } = SOUND_PAGES[page];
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
    for (let i = 0; !(await evaluate(ready)); i++) {
      if (cdp.errors.length) throw new Error(`ページ: ${cdp.errors[0]}`);
      if (i > 150) throw new Error('ページの音の用意が終わらない（30 秒）');
      await new Promise((r) => setTimeout(r, 200));
    }
    const results = [];
    for (const job of jobs) {
      const { b64, peak, bars } = await evaluate(`(${RENDER})(${JSON.stringify(job)}, ${plan})`);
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

// スピーカーの特性を掛ける。ffmpeg の firequalizer（直線位相の FIR）を通し、遅れを切り落として長さを揃える
async function applySpeaker(results, speaker, dir) {
  const gains = SPEAKERS[speaker].map(([hz, db]) => `entry(${hz},${db})`).join(';');
  const delay = Math.round(SPEAKER_DELAY * SAMPLE_RATE), input = path.join(dir, 'speaker-in.raw'), output = path.join(dir, 'speaker-out.raw');
  for (const r of results) {
    writeFileSync(input, r.pcm);
    const frames = r.pcm.length / 4;
    await ffmpeg(['-f', 's16le', '-ar', String(SAMPLE_RATE), '-ac', '2', '-i', input,
      '-af', `firequalizer=delay=${SPEAKER_DELAY}:gain_entry='${gains}',atrim=start_sample=${delay}:end_sample=${delay + frames}`, '-f', 's16le', output]);
    r.pcm = readFileSync(output);
    let peak = 0;
    for (let i = 0; i < r.pcm.length; i += 2) peak = Math.max(peak, Math.abs(r.pcm.readInt16LE(i)));
    r.peak = peak / 32767;
  }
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
const title = (r) => r.seek === undefined ? `${r.label}（${r.bars} 小節）` : r.label;

// ---- 本体 ----
async function main() {
  const options = parseOptions();
  const { page, jobs, base, video, speaker, out } = options;
  const dir = mkdtempSync(path.join(tmpdir(), 'audio-export-'));
  const opened = [];
  try {
    const after = await render(preparePage(ROOT, page, dir), page, jobs);
    if (speaker) await applySpeaker(after, speaker, dir);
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
      const before = await render(preparePage(root, page, dir), page, jobs);
      if (speaker) await applySpeaker(before, speaker, dir);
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
