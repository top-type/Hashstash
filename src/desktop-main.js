import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { createDesktop } from './desktop.js';
import { NETWORK_DIR, LAUNCH_DIR, getLaunchParams, getPublicParams } from './params.js';

const tray = process.argv.includes('--tray');
const home = os.homedir();
const appDir = process.platform === 'win32'
  ? path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Hashstash', 'FullNode')
  : path.join(process.env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'hashstash');

function finished(error) {
  if (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
  if (tray) process.stdin.destroy();
}

try {
  const options = process.argv.slice(2);
  if (options.some(option => !['--tray', '--no-browser', '--launch'].includes(option))) {
    throw new Error('Expected --tray, --no-browser or --launch.');
  }
  const launch = options.includes('--launch');
  const app = await createDesktop({
    dataDir: path.join(appDir, launch ? LAUNCH_DIR : NETWORK_DIR),
    params: launch ? getLaunchParams() : getPublicParams(),
    offline: process.env.HASHSTASH_DESKTOP_OFFLINE === '1',
    log: (line) => console.error(line), onStop: finished,
  });
  const stop = () => app.close().then(() => finished(), finished);
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  if (tray) {
    // The launcher holds the pipe open for the lifetime of its tray icon.
    process.stdin.once('data', stop).once('end', stop).once('error', stop);
  }
  console.log('READY ' + app.url);
  if (!tray && !process.argv.includes('--no-browser')) {
    const browser = spawn('xdg-open', [app.url], { detached: true, stdio: 'ignore' });
    browser.on('error', () => console.error('Open ' + app.url + ' in a browser.'));
    browser.unref();
  }
} catch (error) {
  finished(error);
}
