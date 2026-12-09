// Builds web/cold.html, the cold wallet: one file with its style, its picture and all of
// its code inside, so it can be saved, carried to a computer that is offline, and opened
// there from disk.
//
//   node scripts/build-cold.js          writes web/cold.html, and its SHA-256 into README.md
//
// The code comes from web/lib (the same key and transaction code the site uses) and
// cold/. Each module is wrapped in a function of its own, given what it imports and
// returning what it exports, so the page needs no module loader. The page's policy names
// the hash of that one script: nothing else can run in it, and it can connect to nothing.
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const at = (relative) => fileURLToPath(new URL(`../${relative}`, import.meta.url));
const read = (relative) => fs.readFileSync(at(relative), 'utf8').replace(/\r\n/g, '\n');

/** A module's source as a function body: its imports and exports turned into plain names. */
function wrap(source) {
  const imports = [];
  const exports = [];
  const body = source
    .split('\n')
    .filter((line) => {
      const match = /^import \{([^}]*)\} from '[^']+';\s*$/.exec(line);
      if (!match) {
        if (/^import\b/.test(line)) throw new Error(`cannot inline this import: ${line}`);
        return true;
      }
      imports.push(...match[1].split(',').map((name) => name.trim()).filter(Boolean));
      return false;
    })
    .map((line) => {
      const match = /^export (?:async )?(?:function|const|class) ([A-Za-z0-9_$]+)/.exec(line);
      if (match) exports.push(match[1]);
      else if (/^export\b/.test(line)) throw new Error(`cannot inline this export: ${line}`);
      return line.replace(/^export /, '');
    })
    .join('\n');
  return { imports, exports, body };
}

export function buildCold() {
  const library = wrap(read('web/lib/hashstash.js'));
  const offline = wrap(read('web/lib/offline.js'));
  const page = wrap(read('cold/cold.js'));
  if (library.imports.length) throw new Error('web/lib/hashstash.js must not import anything');
  const script = [
    "'use strict';",
    `const library = (() => {\n${library.body}\nreturn { ${library.exports.join(', ')} };\n})();`,
    `const offline = (({ ${offline.imports.join(', ')} }) => {\n${offline.body}\nreturn { ${offline.exports.join(', ')} };\n})(library);`,
    `(({ ${[...new Set([...library.exports, ...offline.exports])].join(', ')} }) => {\n${page.body}\n})({ ...library, ...offline });`,
  ].join('\n');
  if (script.includes('</script')) throw new Error('the script would end its own tag');
  const hash = createHash('sha256').update(script).digest('base64');
  const policy = `default-src 'none'; script-src 'sha256-${hash}'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'`;
  const logo = `data:image/png;base64,${fs.readFileSync(at('web/logo-64.png')).toString('base64')}`;
  const fill = { POLICY: policy, LOGO: logo, STYLE: read('cold/cold.css').trimEnd(), SCRIPT: script };
  return read('cold/cold.html').replace(/\{\{([A-Z]+)\}\}/g, (_, name) => fill[name]);
}

/** Where README.md states the file's SHA-256, for whoever wants to know that a saved copy is this file. */
export const STATED_HASH = /(\*\*Its SHA-256\*\* is `)([0-9a-f]{64})(`)/;

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  const html = buildCold();
  fs.writeFileSync(at('web/cold.html'), html);
  const hash = createHash('sha256').update(fs.readFileSync(at('web/cold.html'))).digest('hex');
  const readme = fs.readFileSync(at('README.md'), 'utf8');
  if (!STATED_HASH.test(readme)) throw new Error('README.md does not state the SHA-256 of the cold wallet where this script looks for it');
  fs.writeFileSync(at('README.md'), readme.replace(STATED_HASH, (_, before, old, after) => `${before}${hash}${after}`));
  console.log(`web/cold.html written: ${html.length} characters, SHA-256 ${hash} (README.md states it)`);
}
