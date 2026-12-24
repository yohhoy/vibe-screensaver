#!/usr/bin/env node
// 2 つの版の作品を同じ条件で撮り、並べた比較動画と確認用の画像を作る。使い方と例は docs/video.md。
//
//   node tools/video-compare.mjs <作品名> --keep
//   node tools/video-compare.mjs <作品名> [--base HEAD|kept] [--case "名前:式"]... [--scenes 0,1,2] [--presets 0,1,2] [--seconds 4] [--warmup 3] [--seed 1] [--hidden off|auto|秒,秒] [--size 720x1280] [--out 出力先.mp4] [--open]
//
// 撮影は video-export.mjs に任せる。作品の HTML も作業ツリーも変更しない。依存は video-export.mjs と同じで、加えて git と tar。
import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { KEPT_DIR, ROOT, checkoutBase, run } from './common.mjs';
import { pagesWith } from './pages.mjs';

// ---- 設定 ----
const EXPORTER = path.join(ROOT, 'tools', 'video-export.mjs');
const EXPORTER_FILES = ['video-export.mjs', 'common.mjs', 'pages.mjs'];   // 比べる版にも写す、撮影の処理のファイル（tools の下）
const VIDEO_WIDTH = 1920;         // 比較動画の幅の上限（px）。列が 1 つのときは半分にする
const VIDEO_HEIGHT = 1080;        // 比較動画の 1 段の高さの上限（px）。縦長の画面で効く
const DEFAULT_SIZE = '1280x720';  // 撮る画面の大きさ（video-export の既定と同じ）
const SHEET_MAX = 1536;           // 確認用の画像の長辺の上限（px）。これより大きいと、読むときに縮小され、トークンも増える
const X264_CRF = 20;              // 比較動画の画質（小さいほど高画質。0..51）

const USAGE = `使い方: node tools/video-compare.mjs <作品名> [オプション]

上の段に --base の版、下の段に作業ツリーの版を並べる。縦長の画面（--size の高さが幅より大きい）では、1 段に --base・作業ツリーの組を左から並べる。
  --keep          作業ツリーの作品の HTML を、変更前の版として .kept/ に控えて終わる（撮影はしない）
  --base 版       比べる版。git のコミット、作品の HTML のパス、kept（--keep で控えた版）のどれか（既定 HEAD）
  --case "名前:式" 列を 1 つ足す。場面ごとに、収録の最初に式を実行する。複数指定できる（省くと、そのままの 1 列）
  --scenes 0,1,2  シーンの番号（${pagesWith('scenes')} のみ）
  --presets 0,1,2 配色の番号（${pagesWith('presets')} のみ）。--scenes と同時に指定すると、シーン × 配色の場面を撮る
  --seconds S     1 場面の長さ（秒。既定 4）
  --warmup S      各場面の収録前に進めておく時間（秒。既定 3）
  --seed N        乱数の種（既定 1）
  --hidden H      隠し要素。video-export の --hidden と同じ（既定 auto）
  --size WxH      画面の大きさ（既定 1280x720）。縦長の画面は 720x1280。幅・高さとも偶数にする
  --out PATH      出力先（既定 <作品名>-compare.mp4）。確認用の画像を <出力先>.thumbs.jpg に作る
  --open          できた動画を開く`;

// ---- 外部のコマンド ----
const ffmpeg = (args, options) => run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], options);

// ---- 引数 ----
function parseOptions() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      base: { type: 'string', default: 'HEAD' },
      case: { type: 'string', multiple: true, default: [] },
      scenes: { type: 'string' },
      presets: { type: 'string' },
      seconds: { type: 'string', default: '4' },
      warmup: { type: 'string', default: '3' },
      seed: { type: 'string', default: '1' },
      hidden: { type: 'string', default: 'auto' },
      size: { type: 'string', default: DEFAULT_SIZE },
      out: { type: 'string' },
      open: { type: 'boolean', default: false },
      keep: { type: 'boolean', default: false },
    },
  });
  if (positionals.length !== 1) throw new Error(USAGE);
  const kept = path.join(KEPT_DIR, `${positionals[0]}.html`);
  if (values.base === 'kept' && !existsSync(kept)) throw new Error(`控えた版が無い。先に --keep で控える: ${kept}`);
  const cases = values.case.map((spec) => {
    const m = spec.match(/^([^:]+):(.+)$/s);
    if (!m) throw new Error(`--case は「名前:式」で書く: ${spec}`);
    return { label: m[1], code: m[2] };
  });
  const size = values.size.match(/^(\d+)x(\d+)$/);
  if (!size) throw new Error(`--size は「幅x高さ」で書く（例 720x1280）: ${values.size}`);
  return {
    ...values,
    base: values.base === 'kept' ? kept : values.base,
    kept,
    page: positionals[0],
    cases: cases.length ? cases : [{ label: 'そのまま', code: null }],
    frame: { width: Number(size[1]), height: Number(size[2]) },
    // 場面の数は、シーンと配色の組み合わせの数（video-export と同じ）
    sceneCount: (values.scenes?.split(',').length ?? 1) * (values.presets?.split(',').length ?? 1),
    out: path.resolve(values.out ?? `${positionals[0]}-compare.mp4`),
  };
}

// ---- 比べる版を取り出す ----
// 撮影の処理は、どの版でも作業ツリーのもの（EXPORTER_FILES）を使う。取り出した版の video-export.mjs の場所を返す
async function checkoutExporter(base, page, dir) {
  const root = await checkoutBase(base, page, dir, EXPORTER_FILES);
  return path.join(root, 'tools', 'video-export.mjs');
}

// ---- 撮影 ----
async function capture(exporter, options, code, out) {
  const { page, seconds, warmup, seed, hidden, size, scenes, presets, sceneCount } = options;
  const args = [exporter, page, '--seconds', seconds, '--warmup', warmup, '--seed', seed, '--hidden', hidden, '--size', size, '--fade', '0', '--out', out];
  if (scenes) args.push('--scenes', scenes);
  if (presets) args.push('--presets', presets);
  // --at の時刻は動画の中の秒なので、場面ごとにその始まりの時刻で実行する
  if (code) for (let k = 0; k < sceneCount; k++) args.push('--at', `${k * Number(seconds)}:${code}`);
  // 読み込みの失敗と画面の大きさの変化は video-export が撮り直す。大きさの変化は、原因を調べられるよう知らせる
  const log = await run(process.execPath, args);
  for (const line of log.split('\n')) if (line.startsWith('最初から撮り直す')) console.error(line);
}

// ---- 比べる ----
// 場面ごとの差を返す。frames はコマ数、same は完全に一致したコマの数、min は最も低い PSNR（dB）
async function comparePsnr(a, b, sceneCount, dir) {
  await ffmpeg(['-i', a, '-i', b, '-lavfi', 'psnr=stats_file=psnr.log', '-f', 'null', '-'], { cwd: dir });
  const values = (await readFile(path.join(dir, 'psnr.log'), 'utf8')).trim().split('\n')
    .map((line) => Number(line.match(/psnr_avg:(\S+)/)[1].replace('inf', 'Infinity')));
  const perScene = values.length / sceneCount;
  return Array.from({ length: sceneCount }, (_, i) => {
    const part = values.slice(i * perScene, (i + 1) * perScene);
    return { frames: part.length, same: part.filter((v) => v === Infinity).length, min: Math.min(...part) };
  });
}

const describeDiff = ({ frames, same, min }) => (same === frames ? '全コマ一致' : `最小 ${min.toFixed(1)}dB、一致 ${same}/${frames} コマ`);

// files は変更前の列、変更後の列の順。横長の画面では上の段に変更前、下の段に変更後を並べる。
// 縦長の画面では 2 段にすると高くなりすぎるので、1 段に変更前・変更後の組を --case の順に並べる
function compose(files, frame, out) {
  const even = (v) => Math.round(v / 2) * 2;
  const cases = files.length / 2;
  const portrait = frame.height > frame.width;
  const columns = portrait ? files.length : cases;
  const rows = portrait ? 1 : 2;
  const width = even(Math.min(VIDEO_WIDTH / Math.max(columns, 2), VIDEO_HEIGHT * frame.width / frame.height));
  const height = even(width * frame.height / frame.width);
  const place = (i) => (portrait ? [(i % cases) * 2 + Math.floor(i / cases), 0] : [i % cases, Math.floor(i / cases)]);
  const scaled = files.map((_, i) => `[${i}:v]scale=${width}:${height},setsar=1[v${i}]`).join(';');
  const inputs = files.map((_, i) => `[v${i}]`).join('');
  const layout = files.map((_, i) => { const [x, y] = place(i); return `${x * width}_${y * height}`; }).join('|');
  return ffmpeg([
    ...files.flatMap((f) => ['-i', f]),
    '-filter_complex', `${scaled};${inputs}xstack=inputs=${files.length}:layout=${layout}`,
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', String(X264_CRF), '-movflags', '+faststart', out,
  ]).then(() => ({ width: width * columns, height: height * rows, portrait }));
}

// 各場面の最後のコマを縦に並べた 1 枚の画像を作る。最後のコマなら、--case の式で変えた状態が落ち着いている
function makeSheet(video, size, frames, sceneCount, out) {
  const picks = Array.from({ length: sceneCount }, (_, i) => `eq(n\\,${(i + 1) * frames / sceneCount - 1})`).join('+');
  const scale = Math.min(1, SHEET_MAX / size.width, SHEET_MAX / (size.height * sceneCount));
  const even = (v) => Math.round(v * scale / 2) * 2;
  return ffmpeg([
    '-i', video,
    '-vf', `select='${picks}',scale=${even(size.width)}:${even(size.height)},tile=1x${sceneCount}`,
    '-fps_mode', 'vfr', '-frames:v', '1', '-update', '1', '-q:v', '4', out,
  ]);
}

// ---- 実行 ----
async function main() {
  const options = parseOptions();
  const { page, cases, base, sceneCount, out } = options;
  if (options.keep) {
    await mkdir(KEPT_DIR, { recursive: true });
    await copyFile(path.join(ROOT, `${page}.html`), options.kept);
    console.log(`控えた: .kept/${page}.html（--base kept で比べる）`);
    return;
  }
  const thumbs = `${out.replace(/\.mp4$/, '')}.thumbs.jpg`;
  const dir = await mkdtemp(path.join(tmpdir(), 'video-compare-'));
  try {
    const baseExporter = await checkoutExporter(base, page, dir);
    const before = cases.map((_, i) => path.join(dir, `before-${i}.mp4`));
    const after = cases.map((_, i) => path.join(dir, `after-${i}.mp4`));
    // GPU を取り合わないよう、1 本ずつ撮る
    for (const [i, c] of cases.entries()) {
      console.error(`撮影中 (${i + 1}/${cases.length}): ${c.label}`);
      await capture(baseExporter, options, c.code, before[i]);
      await capture(EXPORTER, options, c.code, after[i]);
    }

    const lines = [];
    let frames = 0;
    for (const [i, c] of cases.entries()) {
      const scenes = await comparePsnr(before[i], after[i], sceneCount, dir);
      frames = scenes.reduce((sum, s) => sum + s.frames, 0);
      const detail = scenes.length === 1
        ? describeDiff(scenes[0])
        : scenes.map((s, k) => `場面 ${k + 1}: ${describeDiff(s)}`).join(' / ');
      lines.push(`  ${c.label}: ${detail}`);
    }

    const size = await compose([...before, ...after], options.frame, path.join(dir, 'compare.mp4'));
    await copyFile(path.join(dir, 'compare.mp4'), out);
    await makeSheet(out, size, frames, sceneCount, thumbs);

    const shown = (file) => { const r = path.relative(process.cwd(), file); return r.startsWith('..') ? file : r; };
    const order = cases.map((c) => c.label).join(' / ');
    console.log(size.portrait
      ? `${shown(out)}（${path.basename(base)}・作業ツリーの組を左から ${order}）`
      : `${shown(out)}（上: ${path.basename(base)}、下: 作業ツリー、左から ${order}）`);
    console.log(`確認用の画像: ${shown(thumbs)}（各場面の最後のコマ）`);
    console.log('差（PSNR）:');
    console.log(lines.join('\n'));
    if (options.open) await run('open', [out]);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((e) => { console.error(`Error: ${e.message}`); process.exit(1); });
