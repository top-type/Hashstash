// Package the shared wallet views, fonts and signer into one file. Omit
// website-only sections before computing the inline script's CSP digest.
import fs from 'node:fs';
import path from 'node:path';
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
function bundle(entry) {
  const included = new Map();
  const parts = ["'use strict';"];
  function add(file) {
    if (included.has(file)) return included.get(file);
    const exports = [];
    const source = walletSource(file).replace(/^import \{ ([\w, ]+) \} from '([.][\w./-]+)';$/gm, (_, names, relative) => {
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

export function buildLight({ webDir = path.join(root, 'web') } = {}) {
  const file = (name) => path.join(webDir, name);
  const { version } = JSON.parse(read(path.join(root, 'package.json')));
  const base64 = (name) => fs.readFileSync(file(name)).toString('base64');
  const script = bundle(file('app.js'));
  const policy = "default-src 'none'; script-src 'sha256-" + hash(script).digest('base64') +
    "'; style-src 'unsafe-inline'; connect-src https: http://localhost:* http://127.0.0.1:*; img-src data:; font-src data:; base-uri 'none'; form-action 'none'";
  const licenses = ['inter', 'space-grotesk'].map((name) => '/*\n' + read(file('fonts/' + name + '-LICENSE.txt')) + '\n*/\n').join('');
  const css = licenses + ['style.css', 'metrics.css'].map((name) => walletSource(file(name))).join('\n')
    .replace(/url\('(fonts\/[\w-]+\.woff2)'\)/g, (_, font) => 'url(data:font/woff2;base64,' + base64(font) + ')');
  const html = read(file('index.html'))
    .replace('<html lang="en">', '<html lang="en" data-light>')
    .replace('<title>hashstash</title>', '<title>Hashstash light wallet</title>')
    .replace(/^ +<a [^\n]*data-route="mine".*\n/m, '')
    .replace(/^ +<div class="footer-links">[\s\S]*?^ +<\/div>/m, '      <span>Light wallet v' + version + '</span>')
    .replace('<meta charset="utf-8">', (match) => match + '\n  <meta http-equiv="Content-Security-Policy" content="' + policy + '">')
    .replace('logo-64.png?v=2', 'data:image/png;base64,' + base64('logo-64.png'))
    .replace(/^  <link rel="(?:canonical|preload|stylesheet)".*\n/gm, '')
    .replace('  <script type="module" src="app.js"></script>', () => '  <style>\n' + css + '</style>')
    .replace('</body>', () => '<template id="signer">' + base64('cold.html') + '</template>\n<script>' + script + '</script>\n</body>');
  if (!html.includes('data-light>') || !html.includes(policy) || !html.includes(script) ||
      /<script[^>]*\bsrc=|<link rel="(?:canonical|preload|stylesheet)"|<a [^>]*href="(?!#\/)/i.test(html)) throw new Error('Incomplete standalone light wallet');
  return html;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  const html = buildLight();
  const digest = hash(html).digest('hex');
  fs.writeFileSync(path.join(root, 'web/light.html'), html);
  const doc = path.join(root, 'README.md');
  const before = read(doc);
  const after = before.replace(/(\*\*Light wallet SHA-256\*\* is `)[0-9a-f]{64}(`)/, (_, prefix, suffix) => prefix + digest + suffix);
  if (!after.includes('**Light wallet SHA-256** is `' + digest + '`')) throw new Error('Missing light wallet checksum in README.md');
  if (before !== after) fs.writeFileSync(doc, after);
  console.log('web/light.html SHA-256 ' + digest);
}
