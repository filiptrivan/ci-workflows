// The names a repo's code declares and uses, and the symbol pointers that resolve against them.
// A name only a comment, a log message or a migration's column string still mentions is gone from
// code, which is how a rename is caught.

import { flatCopy, IDENTIFIER, languageOf } from "./scan.mjs";

const NAME = new RegExp(IDENTIFIER, "g");
const TYPE_KEYWORD = "(?:class|interface|record(?:\\s+(?:struct|class))?|struct)";
// What a declared class, interface, record or struct extends or implements.
const HERITAGE = new RegExp(
  `\\b${TYPE_KEYWORD}\\s+(${IDENTIFIER})(?:<[^>{]*>)?(?:\\([^)]*\\))?\\s*(?::|extends|implements)\\s*([^{;=]+)`,
  "g",
);
// A name a file declares: a type, namespace, function or binding keyword before it, or a key that
// opens an object type (`StorefrontProductDTO: {` in generated OpenAPI types).
export const DECLARATION = new RegExp(
  `\\b(?:${TYPE_KEYWORD}|enum|type|namespace|module|function\\*?|def|const|let|var)\\s+(${IDENTIFIER})|^\\s*(${IDENTIFIER})\\??\\s*:\\s*\\{`,
  "gm",
);
// Each name the code of `text`, the contents of a file named `file`, declares, as DECLARATION reads
// one in the names index (nameIndex): comments and strings are blanked first. Each is
// `{ name, line, indent }`: its line (1-based), and the count of blanks that open that line. Empty
// for a file whose language has no names.
export function declarationsIn(file, text) {
  const language = languageOf(file);
  if (!language?.names) return [];
  const { code } = language.scan(text);
  return [...code.matchAll(DECLARATION)].map((match) => {
    const name = match[1] ?? match[2];
    const at = match.index + match[0].lastIndexOf(name);
    const lineStart = code.lastIndexOf("\n", at - 1) + 1;
    return { name, line: code.slice(0, lineStart).split("\n").length, indent: /^[ \t]*/.exec(code.slice(lineStart))[0].length };
  });
}
// A C# partial type: a source generator may add members in a part no tracked file holds.
const PARTIAL = new RegExp(`\\bpartial\\s+${TYPE_KEYWORD}\\s+(${IDENTIFIER})`, "g");
const MAX_HERITAGE_DEPTH = 5;
// Files read at once: all of a big repo's code at once is more memory than a CI runner gives.
const READ_BATCH = 100;

// The index of `files`, code files read with `readAll` (paths to their texts). A file is its
// number in `files`. By name: the files whose code uses it (`code`, comments and strings blanked),
// whose code or strings use it (`withStrings`, comments blanked), and whose string literals are
// exactly it (`literals`); each in order. Also the files that declare each type (`declares`), the
// partial types (`partials`), and by type what it extends (`bases`).
export function nameIndex(files, readAll) {
  const code = new Map();
  const withStrings = new Map();
  const literals = new Map();
  const declares = new Map();
  const partials = new Set();
  const bases = new Map();
  const copies = new Map();
  // One flatCopy of each name, shared by every index.
  const own = (name) => {
    let copy = copies.get(name);
    if (copy === undefined) copies.set((copy = flatCopy(name)), copy);
    return copy;
  };
  const add = (index, found, file) => {
    for (const name of found ?? []) {
      const users = index.get(name);
      if (!users) index.set(own(name), [file]);
      else if (users.at(-1) !== file) users.push(file);
    }
  };
  for (let first = 0; first < files.length; first += READ_BATCH) {
    const texts = readAll(files.slice(first, first + READ_BATCH));
    texts.forEach((text, at) => {
      if (text === undefined) return;
      const file = first + at;
      const scanned = languageOf(files[file]).scan(text);
      const source = scanned.code;
      add(code, source.match(NAME), file);
      add(withStrings, scanned.withStrings.match(NAME), file);
      add(literals, scanned.literals, file);
      for (const match of source.matchAll(DECLARATION)) push(declares, own(match[1] ?? match[2]), file);
      for (const match of source.matchAll(PARTIAL)) partials.add(own(match[1]));
      for (const match of source.matchAll(HERITAGE)) {
        for (const base of match[2].split(/,|\bextends\b|\bimplements\b/)) {
          const name = base.trim().match(new RegExp(`^${IDENTIFIER}`))?.[0];
          if (name) push(bases, own(match[1]), own(name));
        }
      }
    });
  }
  return { code, withStrings, literals, declares, partials, bases };
}

// 1 when a symbol pointer's text resolves in `names` (nameIndex), else 0. Only the head and its
// first member are checked: `Category.Products.Any()` goes on into a library's API, which no
// declaration of ours can vouch for.
export function resolveSymbol(names, text) {
  const [head, member] = text.replace(/\(.*\)$/, "").split(".");
  const { code, withStrings, literals, declares } = names;
  if (!member) return Number(declares.has(head) || usedTogether(code, [head]) || usedTogether(literals, [head]));
  return Number(memberOf(names, head, member) ?? usedTogether(withStrings, [head, member]));
}

// `Type.member`: true when a file declaring the type, or one of ours it extends, uses the member;
// undefined when the type is not ours at all. A type extending one we do not declare (Spiderly's
// `BusinessObject<long>`), or a partial one, may get the member from code no tracked file holds,
// so there it is enough that our code uses the type and the member together somewhere.
function memberOf(names, type, member, depth = 0) {
  const { code, declares, partials, bases } = names;
  const files = declares.get(type);
  if (!files) return undefined;
  const users = new Set(code.get(member));
  if (files.some((file) => users.has(file))) return true;
  let unseen = partials.has(type);
  for (const base of depth < MAX_HERITAGE_DEPTH ? (bases.get(type) ?? []) : []) {
    const found = memberOf(names, base, member, depth + 1);
    if (found) return true;
    if (found === undefined) unseen = true;
  }
  return unseen && usedTogether(code, [type, member]);
}

// Whether one file uses every name of `names`, in `index` (by name, the files that use it).
function usedTogether(index, names) {
  const [first, ...others] = names.map((name) => index.get(name) ?? []);
  const sets = others.map((files) => new Set(files));
  return first.some((file) => sets.every((files) => files.has(file)));
}

export function push(map, key, value) {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}
