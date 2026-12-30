// Keep the downloadable wallets and full node dashboard independent of the
// website. Only the public servers get this layout and the video links.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export function hostedHome() {
  const light = fs.readFileSync(new URL('../web/light.html', import.meta.url), 'utf8');
  const version = /<small>Light wallet v[\d.]+<\/small>/;
  const slot = '<!-- hosted intro -->';
  const balance = '<a class="wallet-link" href="#wallet" hidden></a>';
  const tip = /<span class="tip" id="tip" role="status">[^<]*<\/span>/;
  const title = '<h1 class="visually-hidden" id="wallet-title">Wallet</h1>';
  if (!version.test(light) || !light.includes(slot) || !light.includes(title) || !tip.test(light) ||
      light.split(balance).length !== 3 || !light.includes('</head>')) {
    throw new Error('Unexpected wallet navigation. Check the hosted page before deploying.');
  }
  const css = fs.readFileSync(new URL('./site.css', import.meta.url), 'utf8');
  const intro = '<a class="intro-link" href="intro.html"><span aria-hidden="true">▶</span> What is Hashstash?<small>2:34</small></a>';
  const tutorial = '<a class="intro-link wallet-tutorial" href="wallet-tutorial.html" target="_blank" rel="noopener"><span aria-hidden="true">▶</span> How to use the wallet<small>2:16</small></a>';
  // Move the wallet's two existing balance links into one shared header.
  // Its refresh logic, script hashes and node connections stay unchanged.
  return light.replace(version, '').replace(slot, intro)
    .replace('</head>', () => '<style id="hosted-layout">\n' + css + '</style>\n</head>')
    .replaceAll(balance, '')
    .replace(tip, status => '<div class="site-status">' + balance + status + '</div>')
    .replace(title, title + '\n    ' + tutorial);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  process.stdout.write(hostedHome());
}
