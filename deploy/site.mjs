// Keep the downloadable wallets and full node dashboard independent of the
// website. Only the public servers get this version of the navigation.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export function hostedHome() {
  const light = fs.readFileSync(new URL('../web/light.html', import.meta.url), 'utf8');
  const version = /<small>Light wallet v[\d.]+<\/small>/;
  const slot = '<!-- hosted intro -->';
  if (!version.test(light) || !light.includes(slot)) throw new Error('Unexpected wallet navigation. Check the hosted page before deploying.');
  const intro = '<a class="intro-link" href="intro.html"><span aria-hidden="true">▶</span> What is Hashstash?<small>2:34</small></a>';
  return light.replace(version, '').replace(slot, intro);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  process.stdout.write(hostedHome());
}
