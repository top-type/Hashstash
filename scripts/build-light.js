// Package the shared wallet views, fonts and signer into one file. Omit
// website-only sections before computing the inline script's CSP digest.
import fs from 'node:fs';
import path from 'node:path';
import { buildCold } from './build-cold.js';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const root = fileURLToPath(new URL('../', import.meta.url));
const hash = (data) => createHash('sha256').update(data);
const read = (name) => fs.readFileSync(name, 'utf8').replaceAll('\r\n', '\n');

function walletSource(file) {
  const source = read(file).replace(/^[ \t]*\/\* site-only \*\/\n[\s\S]*?^[ \t]*\/\* end site-only \*\/\n/gm, '');
  if (source.includes('site-only */')) throw new Error('Unmatched site-only marker in ' + file);
  return source;
}

// Only named, relative imports and direct exports are needed by the web app.
// Keep each module scoped. An unfamiliar declaration fails the build.
export function bundle(entry, sourceOf = walletSource) {
  const included = new Map();
  const parts = ["'use strict';"];
  function add(file) {
    if (included.has(file)) return included.get(file);
    const exports = [];
    const source = sourceOf(file).replace(/^import \{ ([\w, ]+) \} from '([.][\w./-]+)';$/gm, (_, names, relative) => {
      const module = add(path.resolve(path.dirname(file), relative));
      return 'const { ' + names + ' } = ' + module + ';';
    }).replace(/^export ((?:async )?(?:function|class|const) (\w+))/gm, (_, definition, name) => {
      exports.push(name);
      return definition;
    });
    if (/^(import|export)\b/m.test(source) || /<\/script/i.test(source)) throw new Error('Unsupported script in ' + file);
    const name = 'module' + included.size;
    included.set(file, name);
    parts.push('const ' + name + ' = (() => {\n' + source + '\nreturn { ' + exports.join(', ') + ' };\n})();');
    return name;
  }
  add(entry);
  return parts.join('\n');
}

export function walletStyle(webDir) {
  const file = (name) => path.join(webDir, name);
  const licenses = ['inter', 'space-grotesk'].map((name) => '/*\n' + read(file('fonts/' + name + '-LICENSE.txt')) + '\n*/\n').join('');
  return licenses + ['style.css', 'metrics.css'].map((name) => walletSource(file(name))).join('\n')
    .replace(/url\('(fonts\/[\w-]+\.woff2)'\)/g, (_, font) => 'url(data:font/woff2;base64,' + fs.readFileSync(file(font)).toString('base64') + ')');
}

export function buildLight({ webDir = path.join(root, 'web') } = {}) {
  const file = (name) => path.join(webDir, name);
  const { version } = JSON.parse(read(path.join(root, 'package.json')));
  const base64 = (name) => fs.readFileSync(file(name)).toString('base64');
  const script = bundle(file('app.js'));
  const policy = "default-src 'none'; script-src 'sha256-" + hash(script).digest('base64') +
    "'; style-src 'unsafe-inline'; connect-src https: http://localhost:* http://127.0.0.1:*; img-src data:; font-src data:; base-uri 'none'; form-action 'none'";
  const css = walletStyle(webDir);
  const html = read(path.join(root, 'test-support/fixed-index.html'))
    .replace('<html lang="en">', '<html lang="en" data-light>')
    .replace('<title>hashstash</title>', '<title>Hashstash light wallet</title>')
    .replace(/^ +<a [^\n]*data-route="mine".*\n/m, '')
    .replace(/^ +<div class="footer-links">[\s\S]*?^ +<\/div>/m, '      <span>Light wallet v' + version + '</span>')
    .replace('<meta charset="utf-8">', (match) => match + '\n  <meta http-equiv="Content-Security-Policy" content="' + policy + '">')
    .replace('logo-64.png?v=2', 'data:image/png;base64,' + base64('logo-64.png'))
    .replace(/^  <link rel="(?:canonical|preload|stylesheet)".*\n/gm, '')
    .replace('  <script type="module" src="app.js"></script>', () => '  <style>\n' + css + '</style>')
    .replace('</body>', () => '<template id="signer">' + Buffer.from(buildCold()).toString('base64') + '</template>\n<script>' + script + '</script>\n</body>');
  if (!html.includes('data-light>') || !html.includes(policy) || !html.includes(script) ||
      /<script[^>]*\bsrc=|<link rel="(?:canonical|preload|stylesheet)"|<a [^>]*href="(?!#\/)/i.test(html)) throw new Error('Incomplete standalone light wallet');
  return html;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  throw new Error('Fixed-price test fixture. Build the public wallets with node scripts/build-curve-wallets.js --public');
}
