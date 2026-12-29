// Keep the downloadable wallets and full node dashboard independent of the
// website. Only the public servers get this version of the navigation.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export function hostedHome() {
  const light = fs.readFileSync(new URL('../web/light.html', import.meta.url), 'utf8');
  const header = /<div class="controls">(<small>Light wallet v[\d.]+<\/small>)\s+(<a href="node.html" [^>]*>Full node<\/a>)\s+(<a href="verify.html" data-site>Verify downloads<\/a>)\s+<\/div>/.exec(light);
  const api = '<a href="api/status" data-site>API</a>';
  if (!header || !light.includes(api)) throw new Error('Unexpected wallet navigation. Check the hosted page before deploying.');
  const [tools, version, node, verify] = header;
  const intro = '<div class="controls"><a href="intro.html"><span class="hash" aria-hidden="true">▶</span> Watch intro &nbsp;<small>2:34</small></a></div>';
  return light.replace(tools, intro).replace(api, [verify, node, version, api].join('\n    '));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  process.stdout.write(hostedHome());
}
