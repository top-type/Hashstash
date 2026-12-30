// Package the shared wallet views, fonts and signer into one file.
import fs from 'node:fs';
import path from 'node:path';

const read = (name) => fs.readFileSync(name, 'utf8').replaceAll('\r\n', '\n');

// Only named, relative imports and direct exports are needed by the web app.
// Keep each module scoped. An unfamiliar declaration fails the build.
export function bundle(entry, sourceOf = read) {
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
  return licenses + read(file('style.css'))
    .replace(/url\('(fonts\/[\w-]+\.woff2)'\)/g, (_, font) => 'url(data:font/woff2;base64,' + fs.readFileSync(file(font)).toString('base64') + ')');
}
