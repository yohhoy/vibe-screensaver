// tools の下のスクリプトで共通の処理。bench.mjs・video-export.mjs・video-compare.mjs・audio-export.mjs で使う（img.mjs は run だけを使う）。
// 作品の一覧と場面の選び方は pages.mjs にある。
import { spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ---- 設定 ----
export const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const KEPT_DIR = path.join(ROOT, '.kept');   // video-compare --keep で変更前の版を控える場所（Git の管理外）。audio-export の --base kept でも使う
export const CHROME = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

// ---- 外部のコマンド ----
// コマンドを実行し、標準出力を返す。失敗したら標準エラーを添えて止める
export function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], ...options });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('exit', (code) => (code === 0 ? resolve(out) : reject(new Error(`${path.basename(command)} が失敗した (${code})\n${err}`))));
  });
}

// ---- 比べる版を取り出す ----
// --base の版を dir の下に取り出し、その場所を返す。作業ツリーのファイルには触らない。
// git のコミットならその版を、作品の HTML のパスなら HEAD の版にその HTML を重ねる。
// tools は tools の下のファイル名の一覧で、取り出した版に作業ツリーのものを写す（古い版には無いことがあるため）
export async function checkoutBase(base, page, dir, tools = []) {
  const file = path.resolve(base);
  const isFile = existsSync(file) && statSync(file).isFile();
  const archive = path.join(dir, 'base.tar');
  const root = path.join(dir, 'base');
  await mkdir(path.join(root, 'tools'), { recursive: true });
  await run('git', ['-C', ROOT, 'archive', '-o', archive, isFile ? 'HEAD' : base]);
  await run('tar', ['-xf', archive, '-C', root]);
  for (const name of tools) await copyFile(path.join(ROOT, 'tools', name), path.join(root, 'tools', name));
  if (isFile) await copyFile(file, path.join(root, `${page}.html`));
  return root;
}

// ---- Chrome ----
// ヘッドレス Chrome を起動する。name は一時的なプロフィールのフォルダの名前に使う
export async function launchChrome(name) {
  const userDataDir = await mkdtemp(path.join(tmpdir(), `${name}-`));   // 普段のプロフィールと分ける
  const chrome = spawn(CHROME, [
    '--headless=new',
    `--user-data-dir=${userDataDir}`,
    '--remote-debugging-port=0',
    '--use-angle=metal',            // ソフトウェア描画に落ちないよう、実際の GPU を使わせる
    '--ignore-gpu-blocklist',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--no-first-run',
    '--no-default-browser-check',
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  const wsUrl = await new Promise((resolve, reject) => {
    let log = '';
    chrome.stderr.on('data', (d) => {
      log += d;
      const m = log.match(/DevTools listening on (ws:\S+)/);
      if (m) resolve(m[1]);
    });
    chrome.on('exit', (code) => reject(new Error(`Chrome が終了した (${code})\n${log}`)));
  });
  return { chrome, wsUrl, userDataDir };
}

// Chrome を終わらせ、終わるまで待つ。重い WebGL のページのあとなどで終了の合図（SIGTERM）に応じないことがあり、
// そのままだと Node も終われないので、waitMs 待っても終わらなければ強制的に終わらせる。
// waitMs の 3 秒は、応じるときは 0.1 秒ほどで終わる（42 秒の動画のあとで実測）のに対して十分に長く、応じないときに待たされても気にならない長さ。
//
// Chrome は起動の 19 秒後（Chromium の chrome/browser/updater/scheduler.cc）から GoogleUpdater を裏で起動する。
// これが標準エラーの管を受け継ぎ、Chrome の終了後も数十秒から数分持ち続ける。管が開いている間は Node が終われないので、
// Chrome が終わったらこちらから閉じる。起動から 19 秒たたずに終わる短い撮影では起きない
export async function stopChrome(chrome, waitMs = 3000) {
  chrome.removeAllListeners('exit');
  if (chrome.exitCode === null && chrome.signalCode === null) {
    const exited = new Promise((resolve) => chrome.once('exit', resolve));
    chrome.kill();
    const timer = setTimeout(() => chrome.kill('SIGKILL'), waitMs);
    await exited;
    clearTimeout(timer);   // 残すと、その時間だけ Node の終了が遅れる
  }
  chrome.stderr.destroy();
}

// console の引数を 1 行の文面にする。オブジェクトは中身でなく型の名前（Object など）になるので、中身は JSON.stringify して渡す
const consoleText = (args) => args.map((a) => a.value ?? a.description ?? '').join(' ');

// Chrome DevTools Protocol でつなぐ。ページのエラー（例外・エラーのログ・console.error）は errors に溜め、onError があれば渡す。
// onLog があれば、ページの console.log の文面を渡す
export async function connectCdp(url, onError = null, onLog = null) {
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  let id = 0;
  const pending = new Map();
  const errors = [];
  const pageError = (text) => { errors.push(text); onError?.(text); };
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) {
      const { resolve, reject } = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) reject(new Error(m.error.message));
      else resolve(m.result);
    } else if (m.method === 'Runtime.exceptionThrown') {
      const d = m.params.exceptionDetails;
      pageError(d.exception?.description ?? d.text);
    } else if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') {
      pageError(m.params.entry.text);
    } else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      // three.js はシェーダーのコンパイルの失敗を例外にせず console.error で出すので、これも拾う
      pageError(consoleText(m.params.args));
    } else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'log') {
      onLog?.(consoleText(m.params.args));
    }
  });
  return {
    ws,
    errors,
    send: (method, params = {}) => new Promise((resolve, reject) => {
      pending.set(++id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    }),
  };
}

// ---- ページに差し込む処理 ----
// 作品のスクリプトより先に実行するスクリプトの一部。同じ種から同じ絵を描くため、乱数を固定する（mulberry32。種は URL の seed）
// reseedRandom() で乱数を種の最初に戻す。場面ごとに呼び、前の場面で引いた乱数の数が次の場面の絵を変えないようにする
export const SEEDED_RANDOM = `
  const seed = Number(new URLSearchParams(location.search).get('seed')) >>> 0;
  let s = seed;
  const reseedRandom = () => { s = seed; };
  Math.random = () => {
    s = (s + 0x6D2B79F5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };`;
