#!/usr/bin/env node
// 作品を 1 コマずつ描き出して、投稿用の動画（H.264）か静止画（PNG）を作る。使い方と例は docs/video.md。
//
//   node tools/video-export.mjs <作品名> [--scenes 0,1,2] [--presets 0,1,2] [--seconds 5] [--warmup 3] [--fade 0.5] [--seed 1,2,3] [--hidden off|auto|秒,秒] [--at "秒:式"]... [--size 1920x1080] [--shots 0,1.5,3] [--out 出力先.mp4|出力先.png]
//
// 作品の HTML は変更しない。手元の HTTP サーバーで配信するときに、収録用の処理を差し込む。
// 依存は Node.js（22 以降。標準の WebSocket を使う）、Google Chrome、ffmpeg（ffprobe を含む）。
import { spawn } from 'node:child_process';
import { readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { ROOT, SEEDED_RANDOM, connectCdp, launchChrome, run, stopChrome } from './common.mjs';
import { CHOICES, HIDDEN, PAGES, choiceExpressions, pagesWith } from './pages.mjs';

// ---- 設定 ----
const WIDTH = 1280;
const HEIGHT = 720;
const FPS = 30;
const JPEG_QUALITY = 0.95;       // コマの画質（0..1）。PNG は 1 枚数 MB あり、約 500 枚で Chrome の Blob のメモリ上限に達する
const X264_CRF = 18;             // 動画の画質（小さいほど高画質。0..51）
const STALL_MS = 180000;         // この時間コマが届かなければ、止まったとみなす
const TRIES = 3;                 // 読み込みの失敗（net::ERR_）か、画面の大きさの変化で撮影が止まったときに、試す回数
const BLANK_LEVEL = 4;           // 場面の中ほどのコマの最も明るい値（0..255）がこれ未満なら、描けていないと警告する
const THUMBS_COLS = 4;            // 確認用の画像の列数
const THUMBS_ROWS = 3;            // 確認用の画像の行数
const THUMB_WIDTH = 320;          // 確認用の画像の 1 コマの幅（px）

// 場面の選び方（--scenes・--presets）は pages.mjs の CHOICES。両方を持つ作品は同時に指定でき、シーンと配色の組み合わせごとに 1 場面撮る。
// 省いた方は、作品が起動時に選んだまま

const USAGE = `使い方: node tools/video-export.mjs <作品名> [オプション]

作品名: ${PAGES.join(' ')}
  --scenes 0,1,2  シーンの番号（${pagesWith('scenes')} のみ）。番号ごとに 1 場面撮る
  --presets 0,1,2 配色の番号（${pagesWith('presets')} のみ）。番号ごとに 1 場面撮る。
                  --scenes と同時に指定すると、シーンごとに配色を順に替えて撮る（シーン × 配色の場面の数）
  --seconds S     1 場面の長さ（秒。既定 5。静止画では収録を始めてから撮るまでの秒数で、既定 0）
  --warmup S      各場面の収録前に進めておく時間（秒。既定 3）
  --fade S        各場面の最初と最後のフェード（秒。既定 0.5。0 で無し。静止画では使わない）
  --seed 1,2,3    乱数の種（既定 1）。静止画（.png）なら複数並べられ、種ごとにページを開き直して同じ場面・時刻を撮る
  --hidden H      隠し要素（${Object.keys(HIDDEN).join('・')} のみ）。auto は作品に任せる（既定）、off は出さない、
                  秒の並び（例 2,8.5）は自然には出さず、動画のその時刻に呼び出す
  --at "秒:式"    動画の時刻に式を実行する。作品のスクリプトの変数を使える。複数指定できる。
                  式の中の console.log は「ページ: 」を付けて標準出力に出る（数値を確かめるのに使う）
  --size WxH      画面の大きさ（既定 1280x720）。縦長の画面は 720x1280。動画では幅・高さとも偶数にする
  --shots 0,1.5   静止画を撮る時刻（収録を始めてからの秒）。場面ごとに各時刻のコマを撮る（.png のときだけ。--seconds の代わり）
  --out PATH      出力先（既定 <作品名>.mp4）。.png なら、各場面の最後のコマを PNG にする（2 枚以上なら <名前>-1.png のように番号を付け、
                  並べた確認用の画像を <名前>.sheet.jpg に作る）。動画では確認用の画像を <出力先>.thumbs.jpg に作る`;

// 撮影の途中で画面の大きさが変わったときの、エラーの文面の始まり。ページで投げ、撮り直すかの判断に使う
const SIZE_CHANGED = '撮影の途中で画面の大きさが変わった';

// ---- ページに差し込む処理 ----
// <body> の直後に置く。common.js のあと、作品のモジュールの前に実行される
const PRELUDE = `<script>
(() => {
${SEEDED_RANDOM}
  const openedAt = Date.now();     // 実時間。大きさが変わった時刻を伝えるのに使う
  let now = 0;
  performance.now = () => now;

  // コマ数の少ない作品（papersea は 1 秒に 10 回）は、書き出しの 30fps のうち描かないコマがある。
  // 描いた絵が残るようにする（残さないと、そのコマが黒く写る）
  const getContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (type, options) {
    return getContext.call(this, type, type === 'webgl2' ? { ...options, preserveDrawingBuffer: true } : options);
  };

  // 作品の暗転は DOM の #fade で canvas に写らないので、--at で切り替えてもすぐに切り替える
  Common.fadeAndRun = (change) => change();

  async function post(url, body) {
    for (let attempt = 1; ; attempt++) {
      try {
        const res = await fetch(url, { method: 'POST', body });
        if (res.ok) return;
        throw new Error(url + ': ' + res.status);
      } catch (e) {
        if (attempt >= 3) throw e;
      }
    }
  }

  // 作品の「開始」節の最後で呼ばれる
  window.__exportStart = async ({ renderer, tick, choices, evaluate, summon }) => {
    const plan = await (await fetch('/__plan')).json();
    const source = renderer.domElement;
    if (source.width !== plan.width || source.height !== plan.height) {
      throw new Error('描画先の大きさが違う: ' + source.width + 'x' + source.height);
    }
    // 大きさは固定してあるが、途中で変わることがある。変わったまま撮り続けないよう、毎コマ確かめる
    const checkSize = (where) => {
      if (innerWidth === plan.width && innerHeight === plan.height && source.width === plan.width && source.height === plan.height) return;
      throw new Error('${SIZE_CHANGED}（' + where + '、' + new Date().toTimeString().slice(0, 8) + '、ページを開いてから ' + ((Date.now() - openedAt) / 1000).toFixed(1) + ' 秒）: 表示領域 '
        + innerWidth + 'x' + innerHeight + '、canvas ' + source.width + 'x' + source.height + '（指定 ' + plan.width + 'x' + plan.height + '）');
    };
    const gl = renderer.getContext();
    const px = new Uint8Array(4);
    const advance = () => { now += 1000 / plan.fps; tick(now); };

    const canvas = Object.assign(document.createElement('canvas'), { width: plan.width, height: plan.height });
    const ctx = canvas.getContext('2d', { alpha: false });
    // 作品の canvas の上に重ねた canvas（leakykit の譜面など）も写す。濃さは CSS の opacity の行き先の値にする（移り変わりは実時間で進むため）
    const overlays = [...document.querySelectorAll('canvas')].filter((c) => c !== source && c.isConnected);
    const probe = Object.assign(document.createElement('canvas'), { width: 32, height: 18 });
    const probeCtx = probe.getContext('2d', { willReadFrequently: true });
    // 描いた直後に写す。あとの task になると WebGL の canvas は空になっていることがある
    // mean: 輝度の平均、max: 最も明るい値（どちらも 0..255）
    const brightness = () => {
      probeCtx.drawImage(source, 0, 0, probe.width, probe.height);
      const { data } = probeCtx.getImageData(0, 0, probe.width, probe.height);
      let max = 0, sum = 0;
      for (let i = 0; i < data.length; i += 4) {
        max = Math.max(max, data[i], data[i + 1], data[i + 2]);
        sum += 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
      }
      return { mean: Math.round(sum / (data.length / 4)), max };
    };

    const results = [];
    let frame = 0;
    for (const [sceneIndex, scene] of plan.scenes.entries()) {
      // 乱数を種の最初に戻す。同じ場面は、単独で撮っても、ほかの場面に続けて撮っても、前の場面の変更があっても同じ乱数で始まる
      reseedRandom();
      // シーンを選んでから配色を選ぶ（シーンを替えると配色を選び直す作品があるため）
      const names = [];
      for (const kind of ['scenes', 'presets']) {
        const i = scene[kind];
        if (i === null) continue;
        const choice = choices[kind];
        if (i >= choice.names.length) throw new Error('--' + kind + ' の番号は 0〜' + (choice.names.length - 1) + ': ' + choice.names.join(', '));
        choice.select(i);
        names.push(choice.names[i]);
      }
      for (let i = 0; i < plan.warmupFrames; i++) {
        advance();
        checkSize('場面 ' + (sceneIndex + 1) + ' の準備の ' + i + ' コマ目');
        gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);   // 命令を溜めすぎないよう、GPU の完了を待つ
        if (i % 300 === 299) await post('/__alive');                 // 長い準備の間も、止まっていないと伝える
      }
      let level = 0;
      const shots = [];
      for (let i = 0; i < plan.sceneFrames; i++, frame++) {
        for (const at of plan.at) if (at.frame === frame) evaluate(at.code);
        for (const f of plan.summonFrames) if (f === frame) summon();
        advance();
        checkSize('場面 ' + (sceneIndex + 1) + ' の ' + i + ' コマ目、通算 ' + frame + ' コマ目');
        if (i === plan.sceneFrames >> 1) level = brightness().max;
        const shot = plan.still ? plan.shotFrames.indexOf(i) : -1;
        if (plan.still && shot < 0) continue;   // 静止画は --shots の時刻（既定は最後）のコマだけ撮る
        if (plan.still) shots.push(brightness());
        const fade = plan.fadeFrames ? Math.min(1, i / plan.fadeFrames, (plan.sceneFrames - 1 - i) / plan.fadeFrames) : 1;
        ctx.globalAlpha = 1;
        ctx.fillStyle = '#000';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.globalAlpha = fade;
        ctx.drawImage(source, 0, 0);
        for (const c of overlays) {
          const alpha = Number(c.style.opacity || 1);
          if (!(alpha > 0) || !c.width) continue;
          ctx.globalAlpha = fade * alpha;
          ctx.drawImage(c, 0, 0, canvas.width, canvas.height);
        }
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, plan.still ? 'image/png' : 'image/jpeg', plan.jpegQuality));
        await post(plan.still ? '/__still?n=' + (sceneIndex * plan.shotFrames.length + shot) : '/__frame?n=' + frame, blob);
      }
      results.push({ name: names.length ? names.join(' / ') : null, level, shots });
    }
    await post('/__done', JSON.stringify(results));
  };
})();
</script>`;

// 作品の開始の処理を、収録の開始に置き換える。見つからないときは止める（黙って別の物を撮らないため）
function instrument(html, page, hidden) {
  const anchor = 'renderer.setAnimationLoop(tick);';
  if (html.split('<body>').length !== 2) throw new Error(`${page}: <body> が 1 か所ではない`);
  if (html.split(anchor).length !== 2) throw new Error(`${page}: 「${anchor}」が 1 か所ではない`);
  // 隠し要素は、自然な出現（作品が待ち時間で呼ぶ関数）を空の関数に差し替えて止め、元の関数は呼び出し用に取っておく。
  // 作品の関数は function 宣言なので、モジュールの中なら代入で差し替えられる
  const fn = HIDDEN[page];
  const hook = hidden.mode === 'auto' ? 'const summon = () => {};'
    : `const summon = ${fn}; ${fn} = () => {};`;
  // evaluate は作品のモジュールの中で eval するので、--at の式から作品の変数が見える
  return html
    .replace('<body>', () => `<body>\n${PRELUDE}`)
    .replace(anchor, () => `${hook}\nwindow.__exportStart({ renderer, tick, choices: ${choiceExpressions(page)}, evaluate: (code) => eval(code), summon });`);
}

// ---- ffmpeg ----
function startEncoder(output) {
  const encoder = spawn('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'image2pipe', '-c:v', 'mjpeg', '-framerate', String(FPS), '-i', '-',
    // JPEG はフルレンジの BT.601。変換しないと、再生するときの色の範囲と色味がずれる
    '-vf', 'scale=in_range=pc:out_range=tv:in_color_matrix=bt601:out_color_matrix=bt709,format=yuv420p,setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709',
    '-c:v', 'libx264', '-crf', String(X264_CRF), '-preset', 'medium', '-movflags', '+faststart',
    '-f', 'mp4', output,
  ], { stdio: ['pipe', 'ignore', 'pipe'] });
  let log = '';
  encoder.stderr.on('data', (d) => { log += d; });
  const finished = new Promise((resolve, reject) => {
    encoder.on('error', reject);
    encoder.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg が失敗した (${code})\n${log}`))));
  });
  encoder.stdin.on('error', () => {});   // ffmpeg が先に落ちたときの理由は finished で伝える
  return { encoder, finished };
}

async function verify(file, expectedFrames, width, height) {
  const probe = JSON.parse(await run('ffprobe', [
    '-v', 'error', '-select_streams', 'v:0', '-count_frames', '-of', 'json',
    '-show_entries', 'stream=width,height,pix_fmt,color_range,nb_read_frames', file,
  ])).streams[0];
  const frames = Number(probe.nb_read_frames);
  if (probe.width !== width || probe.height !== height || frames !== expectedFrames || probe.pix_fmt !== 'yuv420p' || probe.color_range !== 'tv') {
    throw new Error(`書き出した動画が想定と違う: ${JSON.stringify(probe)}（${expectedFrames} コマの想定）`);
  }
}

function makeThumbs(file, thumbs, frames) {
  const every = Math.max(1, Math.floor(frames / (THUMBS_COLS * THUMBS_ROWS)));
  return run('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y', '-i', file,
    '-vf', `select='eq(mod(n\\,${every})\\,${every >> 1})',scale=${THUMB_WIDTH}:-2,tile=${THUMBS_COLS}x${THUMBS_ROWS}`,
    '-fps_mode', 'vfr', '-frames:v', '1', '-q:v', '4', thumbs,
  ]);
}

// 静止画を縮小して 1 枚に並べる。時刻が複数なら 1 行に 1 場面の各時刻、そうでなければ THUMBS_COLS 枚ずつ並べる
function makeSheet(pattern, sheet, count, shotCount) {
  const cols = shotCount > 1 ? shotCount : Math.min(THUMBS_COLS, count);
  return run('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y', '-start_number', '1', '-i', pattern,
    '-vf', `scale=${THUMB_WIDTH}:-2,tile=${cols}x${Math.ceil(count / cols)}`,
    '-frames:v', '1', '-q:v', '4', sheet,
  ]);
}

// ---- Chrome ----
// エラーの文面の要約。1 行目と、シェーダーのコンパイルの失敗なら GLSL のエラーの行（ERROR:）を残す
function errorSummary(text) {
  const [first, ...rest] = text.split('\n');
  return [first, ...rest.filter((l) => l.includes('ERROR:')).slice(0, 3)].join('\n');
}

// ページのタブにつなぐ。ページのエラーが起きたら onError に渡す。console.log は標準出力に出す
async function connectPage(wsUrl, onError) {
  const list = await (await fetch(`http://${new URL(wsUrl).host}/json/list`)).json();
  return connectCdp(list.find((t) => t.type === 'page').webSocketDebuggerUrl,
    (text) => onError(new Error(`ページのエラー: ${errorSummary(text)}`)),
    (text) => console.log(`ページ: ${text}`));
}

// ---- 収録 ----
function parseOptions() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      scenes: { type: 'string' },
      presets: { type: 'string' },
      seconds: { type: 'string' },
      warmup: { type: 'string', default: '3' },
      size: { type: 'string' },
      shots: { type: 'string' },
      fade: { type: 'string', default: '0.5' },
      seed: { type: 'string', default: '1' },
      hidden: { type: 'string', default: 'auto' },
      at: { type: 'string', multiple: true, default: [] },
      out: { type: 'string' },
    },
  });
  const page = positionals[0];
  if (positionals.length !== 1 || !PAGES.includes(page)) throw new Error(USAGE);
  if (values.scenes && !CHOICES[page]?.scenes) throw new Error(`${page} にシーンの定義は無い。--scenes は ${pagesWith('scenes')} だけで使える`);
  if (values.presets && !CHOICES[page]?.presets) throw new Error(`${page} に配色の定義は無い。--presets は ${pagesWith('presets')} だけで使える`);

  // 出力先が .png なら静止画（各場面の最後のコマを PNG にする）
  const out = path.resolve(values.out ?? `${page}.mp4`);
  const still = /\.png$/i.test(out);
  if (!still && !/\.mp4$/i.test(out)) throw new Error(`--out は .mp4（動画）か .png（静止画）: ${out}`);
  const size = values.size?.match(/^(\d+)x(\d+)$/);
  if (values.size && !(size && Number(size[1]) >= 16 && Number(size[2]) >= 16)) throw new Error(`--size は「幅x高さ」で書く（例 1920x1080）: ${values.size}`);
  // H.264（yuv420p）は奇数の幅・高さを扱えない
  if (size && !still && (Number(size[1]) % 2 || Number(size[2]) % 2)) throw new Error(`動画の --size は幅・高さとも偶数にする: ${values.size}`);

  if (values.shots && !still) throw new Error('--shots は静止画（.png）だけで使える');
  if (values.shots && values.seconds) throw new Error('--shots と --seconds は同時に使えない（--shots の最後の時刻まで収録する）');
  const shots = values.shots?.split(',').map(Number);
  if (shots && !shots.every((t, i) => t >= 0 && (i === 0 || t > shots[i - 1]))) throw new Error(`--shots は増えていく秒の並びで書く（例 0,1.5,3）: ${values.shots}`);
  const seconds = shots ? shots.at(-1) : Number(values.seconds ?? (still ? 0 : 5));
  const fade = still ? 0 : Number(values.fade);
  const warmup = Number(values.warmup);
  if (!(seconds >= 0) || (!still && !(seconds > 0)) || !(warmup >= 0) || !(fade >= 0)) throw new Error(USAGE);
  if (fade * 2 > seconds) throw new Error('--fade は --seconds の半分以下にする');
  const seeds = values.seed.split(',');
  if (seeds.length > 1 && !still) throw new Error('--seed に複数の種を並べられるのは静止画（.png）だけ');

  // 場面ごとのシーンと配色の番号。null は選ばず、起動時のまま撮る
  const numbers = (kind) => values[kind]?.split(',').map((v) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0) throw new Error(`--${kind} の番号が正しくない: ${v}`);
    return n;
  }) ?? [null];
  const scenes = numbers('scenes').flatMap((sceneNo) => numbers('presets').map((preset) => ({ scenes: sceneNo, presets: preset })));
  const shotFrames = shots ? shots.map((t) => Math.round(t * FPS)) : null;
  // 静止画は 0 秒でも 1 コマ撮る。--shots なら最後の時刻のコマまで
  const sceneFrames = shotFrames ? shotFrames.at(-1) + 1 : Math.max(1, Math.round(seconds * FPS));
  const totalFrames = scenes.length * sceneFrames;
  // 隠し要素: auto（作品に任せる）・off（出さない）・秒の並び（その時刻に呼び出す）
  const hiddenTimes = ['auto', 'off'].includes(values.hidden) ? [] : values.hidden.split(',').map(Number);
  if (values.hidden !== 'auto' && !HIDDEN[page]) throw new Error(`${page} に隠し要素は無い。--hidden は ${Object.keys(HIDDEN).join('・')} だけで使える`);
  if (hiddenTimes.some((t) => !(t >= 0 && Math.round(t * FPS) < totalFrames))) throw new Error(`--hidden は auto・off・動画の中の秒の並び（0〜${seconds * scenes.length} 未満）で書く: ${values.hidden}`);
  const at = values.at.map((spec) => {
    const m = spec.match(/^([\d.]+):(.+)$/s);
    const frame = m && Math.round(Number(m[1]) * FPS);
    if (!m) throw new Error(`--at は「動画の中の秒:式」で書く: ${spec}`);
    if (!(frame < totalFrames)) throw new Error(`--at の時刻は 0〜${(totalFrames - 1) / FPS} 秒（最後のコマ）までにする: ${spec}`);
    return { frame, code: m[2] };
  });
  return {
    page,
    hidden: { mode: values.hidden === 'auto' ? 'auto' : 'off' },
    seeds,
    out,
    plan: {
      width: size ? Number(size[1]) : WIDTH, height: size ? Number(size[2]) : HEIGHT, fps: FPS, jpegQuality: JPEG_QUALITY,
      still,
      shotFrames: shotFrames ?? [sceneFrames - 1],
      shots: shots ?? [seconds],
      scenes, sceneFrames, at,
      summonFrames: hiddenTimes.map((t) => Math.round(t * FPS)),
      warmupFrames: Math.round(warmup * FPS),
      fadeFrames: Math.round(fade * FPS),
    },
    totalFrames,
  };
}

async function main() {
  const { page, hidden, seeds, out, plan, totalFrames } = parseOptions();
  const partial = `${out}.part`;
  const thumbs = `${out.replace(/\.mp4$/, '')}.thumbs.jpg`;
  // 静止画は ffmpeg を使わず、ページが送ってきた PNG をそのまま書く
  const { encoder, finished } = plan.still ? { encoder: null, finished: Promise.resolve() } : startEncoder(partial);
  const stills = new Map();   // 静止画の番号（種・場面・時刻の順）→ PNG
  let stillOffset = 0;        // いま撮っている種の、最初の静止画の番号

  // 収録の終わりは種ごとに待つ。失敗は覚えておき、あとの種を待つときにも返す
  let settle = null;
  let failure = null;
  const fail = (e) => { failure ??= e; settle?.reject(e); };
  const recorded = () => new Promise((resolve, reject) => { settle = { resolve, reject }; if (failure) reject(failure); });
  finished.catch(fail);
  let received = 0;
  let lastFrameAt = Date.now();
  let lastTenth = 0;

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const name = path.basename(url.pathname);
    const reply = (code, type, body) => { res.writeHead(code, type ? { 'content-type': type } : {}); res.end(body); };
    if (name === 'favicon.ico') return reply(204);
    if (name === '__plan') return reply(200, 'application/json', JSON.stringify(plan));
    if (name === '__alive') {
      lastFrameAt = Date.now();
      return reply(200);
    }
    if (name === '__frame' || name === '__done' || name === '__still') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = Buffer.concat(chunks);
      if (name === '__done') {
        settle.resolve(JSON.parse(body));
        return reply(200);
      }
      if (name === '__still') {
        lastFrameAt = Date.now();
        stills.set(stillOffset + Number(url.searchParams.get('n')), body);
        return reply(200);
      }
      // 送り直されたコマは書かない。ffmpeg が受け取ってから返すと、ページが先走らずメモリも溜まらない
      lastFrameAt = Date.now();
      if (Number(url.searchParams.get('n')) !== received) return reply(200);
      received++;
      const tenth = Math.floor((received * 10) / totalFrames);
      if (tenth > lastTenth) {
        lastTenth = tenth;
        console.error(`${tenth * 10}% (${received}/${totalFrames} コマ)`);
      }
      encoder.stdin.write(body, () => reply(200));
      return;
    }
    try {
      let body = await readFile(path.join(ROOT, name));
      if (PAGES.includes(name.replace(/\.html$/, ''))) body = instrument(body.toString(), page, hidden);
      const type = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' }[path.extname(name)];
      reply(200, type ?? 'application/octet-stream', body);
    } catch (e) {
      fail(e);
      reply(404);
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  const { chrome, wsUrl, userDataDir } = await launchChrome('video-export');
  chrome.on('exit', (code) => fail(new Error(`Chrome が終了した (${code})`)));
  const stallTimer = setInterval(() => {
    if (Date.now() - lastFrameAt > STALL_MS) fail(new Error(`${STALL_MS / 1000} 秒間コマが届かない（${received}/${totalFrames} コマで停止）`));
  }, 1000);

  let cdp;
  try {
    cdp = await connectPage(wsUrl, fail);
    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');
    await cdp.send('Page.enable');
    // --window-size は当てにならず、高さが奇数になると H.264 で失敗する。大きさはここで固定する
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: plan.width, height: plan.height, deviceScaleFactor: 1, mobile: false });
    // 種ごとにページを開き直す（乱数はページを開いたときに種から決まる）。種が複数なら場面の名前に種を付ける
    const results = [];
    for (const [k, seed] of seeds.entries()) {
      stillOffset = k * plan.scenes.length * plan.shotFrames.length;
      const done = recorded();
      await cdp.send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/${page}.html?seed=${encodeURIComponent(seed)}` });
      const label = seeds.length > 1 ? `seed ${seed}` : null;
      for (const r of await done) results.push({ ...r, name: [label, r.name].filter(Boolean).join(' / ') || null });
    }
    // リポジトリの中なら短く出す
    const shown = (file) => { const r = path.relative(process.cwd(), file); return r.startsWith('..') ? file : r; };
    const names = results.map((r) => r.name).filter(Boolean).join(' / ');
    if (plan.still) {
      // 2 枚以上なら <名前>-1.png のように、場面ごと・時刻の順に番号を付ける
      const shots = results.flatMap((r) => r.shots.map((b, k) => ({ ...b, name: r.name, time: plan.shots[k] })));
      const files = shots.map((_, i) => (shots.length === 1 ? out : out.replace(/\.png$/i, `-${i + 1}.png`)));
      for (const [i, file] of files.entries()) {
        if (!stills.has(i)) throw new Error(`${i + 1} 枚目の静止画が届かなかった`);
        await writeFile(file, stills.get(i));
        const { size } = await stat(file);
        const { name, time, mean, max } = shots[i];
        console.log(`${shown(file)}: ${plan.width}x${plan.height} PNG ${(size / 1e6).toFixed(1)}MB ${time}秒 明るさ 平均 ${mean}・最大 ${max}${name ? ` [${name}]` : ''}`);
      }
      if (files.length > 1) {
        const sheet = out.replace(/\.png$/i, '.sheet.jpg');
        await makeSheet(out.replace(/\.png$/i, '-%d.png'), sheet, files.length, plan.shots.length);
        console.log(`確認用の画像: ${shown(sheet)}（1 行に ${plan.shots.length > 1 ? '1 場面の各時刻' : `${Math.min(THUMBS_COLS, files.length)} 枚`}）`);
      }
    } else {
      encoder.stdin.end();
      await finished;
      await verify(partial, totalFrames, plan.width, plan.height);
      await rename(partial, out);
      await makeThumbs(out, thumbs, totalFrames);
      const { size } = await stat(out);
      console.log(`${shown(out)}: ${plan.width}x${plan.height} ${FPS}fps ${(totalFrames / FPS).toFixed(1)}秒 ${totalFrames}コマ ${(size / 1e6).toFixed(1)}MB${names ? ` [${names}]` : ''}`);
      console.log(`確認用の画像: ${shown(thumbs)}`);
    }
    for (const [i, r] of results.entries()) {
      if (r.level < BLANK_LEVEL) console.error(`警告: 場面 ${i + 1}${r.name ? `（${r.name}）` : ''} の中ほどのコマが真っ暗（最大 ${r.level}）`);
    }
  } catch (e) {
    // 止まるのを待ってから消す。先に消すと、ffmpeg が作り直して残ることがある
    encoder?.kill('SIGKILL');
    await finished.catch(() => {});
    await rm(partial, { force: true });
    throw e;
  } finally {
    clearInterval(stallTimer);
    cdp?.ws.close();
    await stopChrome(chrome);
    server.closeAllConnections();
    server.close();
    await new Promise((r) => setTimeout(r, 500));
    await rm(userDataDir, { recursive: true, force: true }).catch(() => {});
  }
}

// 読み込みの失敗（net::ERR_）は一時的なことが多く、画面の大きさの変化も毎回は起きないので、Chrome から撮り直す
async function mainWithRetry() {
  for (let attempt = 1; ; attempt++) {
    try {
      return await main();
    } catch (e) {
      const resized = e.message.includes(SIZE_CHANGED);
      if (attempt >= TRIES || !(resized || e.message.includes('net::ERR_'))) throw e;
      // 大きさの変化は標準出力に出し、video-compare から見えるようにする
      if (resized) console.log(`最初から撮り直す: ${e.message}`);
      else console.error('読み込みに失敗したので撮り直す');
    }
  }
}
mainWithRetry().catch((e) => { console.error(`Error: ${e.message}`); process.exit(1); });
