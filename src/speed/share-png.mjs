import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { renderDashboardHtml } from '../ui/dashboard.mjs';

const execFileAsync = promisify(execFile);
const MAC_CHROMES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
];
const PATH_CHROMES = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'];
const PNG_PREFIX = 'data:image/png;base64,';

const executable = (file) => {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
};

/** MODELPACE_CHROME 优先；其次 macOS 默认安装位置，再找 PATH。 */
export function findChrome(env = process.env) {
  if (env.MODELPACE_CHROME) {
    if (!executable(env.MODELPACE_CHROME)) throw new Error(`MODELPACE_CHROME is not an executable file: ${env.MODELPACE_CHROME}`);
    return env.MODELPACE_CHROME;
  }
  const found = MAC_CHROMES.find(executable)
    ?? PATH_CHROMES.map((name) => (env.PATH ?? '').split(path.delimiter).map((dir) => path.join(dir, name)).find(executable)).find(Boolean);
  if (!found) throw new Error('Chrome or Chromium not found: install one, or set MODELPACE_CHROME to its executable');
  return found;
}

/** 用无头 Chrome 打开自包含页面，页面把分享图的 PNG 数据写进 DOM，再取回字节：不点击，不开服务。 */
export async function renderSharePng({ speed, lang, now = Date.now(), env = process.env, timeoutMs = 60_000 }) {
  const chrome = findChrome(env);
  const html = renderDashboardHtml({
    speedRanking: speed.ranking,
    options: { now, days: speed.days, warnings: speed.warnings, sinceDay: speed.sinceDay, untilDay: speed.untilDay, sharePng: { lang } },
  });
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'modelpace-share-'));
  try {
    const page = path.join(work, 'share.html');
    fs.writeFileSync(page, html, 'utf8');
    const { stdout } = await execFileAsync(
      chrome,
      ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', `--user-data-dir=${path.join(work, 'profile')}`, '--virtual-time-budget=10000', '--dump-dom', pathToFileURL(page).href],
      { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' },
    );
    const text = /<pre id="t3d-share-png">([^<]*)<\/pre>/.exec(stdout)?.[1];
    if (text === undefined) throw new Error('Chrome did not return a share image');
    if (!text.startsWith(PNG_PREFIX)) throw new Error('No rows to draw: every row has too few long-output samples or was hidden');
    return Buffer.from(text.slice(PNG_PREFIX.length), 'base64');
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}
