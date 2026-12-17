// One checkout, or one commit of a clone (tree mode, tree.mjs). It holds the repo's files, its
// settings and its siblings. It also holds the indexes a pointer resolves against: paths, headings,
// the names code declares and uses, and ADR numbers. Each index is built on first use. Every read
// of a file's contents goes through the Repo, so a tree-mode Repo answers as a checkout does.

import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, join, posix, resolve, sep } from "node:path";
import { Checkout } from "./checkout.mjs";
import { headingTargetsIn, headwordTargetsIn, oldNameRowsIn } from "./headings.mjs";
import { SiblingTreeError } from "./sibling-tree.mjs";
import { MissingRefError, Tree } from "./tree.mjs";
import { extensionOf, IDENTIFIER, languageOf, skipString } from "./scan.mjs";

// What an import of an extensionless specifier may land on, in the order a bundler tries.
export const MODULE_SUFFIXES = ["ts", "tsx", "mts", "js", "jsx", "mjs", "cjs"].flatMap((extension) => [
  `.${extension}`,
  `/index.${extension}`,
]);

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
// A C# partial type: a source generator may add members in a part no tracked file holds.
const PARTIAL = new RegExp(`\\bpartial\\s+${TYPE_KEYWORD}\\s+(${IDENTIFIER})`, "g");
const MAX_HERITAGE_DEPTH = 5;
const STOPWORDS = new Set(
  "the and for its are was not but with from into that this than then them they our one all any can each has had have who why how what when where which while".split(
    " ",
  ),
);

// JSON plus `//` and `/* */` comments and trailing commas, the way editors read a `.jsonc` file.
function parseJsonc(text) {
  let json = "";
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '"') {
      const end = skipString(text, i, '"');
      json += text.slice(i, end);
      i = end - 1;
    } else if (text.startsWith("//", i)) {
      while (i < text.length && text[i] !== "\n") i++;
      json += "\n";
    } else if (text.startsWith("/*", i)) {
      i = text.indexOf("*/", i + 2) + 1 || text.length;
    } else json += text[i];
  }
  return JSON.parse(json.replace(/,(\s*[}\]])/g, "$1"));
}

function words(text) {
  return text
    .toLowerCase()
    .replace(/['’]/g, "")
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length >= 3 && !STOPWORDS.has(word) && !/^\d+$/.test(word));
}

// One checkout, or one commit of a clone, and what a pointer resolves against in it.
export class Repo {
  // `siblingTrees`, by sibling name, the tree each named sibling is read at, and `cloneTrees`, by a
  // clone's real path, the tree each sibling whose path lands on that clone is read at
  // (sibling-tree.mjs). `at`, in tree mode only (Repo.at): `{ tree, siblingRefs }`.
  constructor(root, siblingsBeside = root, { siblingTrees = new Map(), cloneTrees = new Map() } = {}, at = undefined) {
    this.root = root;
    this.siblingsBeside = siblingsBeside;
    this.siblingTrees = siblingTrees;
    this.cloneTrees = cloneTrees;
    // Where the files come from: a Checkout (checkout.mjs) or a Tree (tree.mjs).
    this.source = at?.tree ?? new Checkout(root);
    this.siblingRefs = at?.siblingRefs;
    this.config = Repo.parseConfig(this.source.config());
    const { files, links } = this.source.list();
    const linked = linkedFiles(files, links);
    // `scanned` are real files; `files` adds the paths that reach a file through a symlinked
    // directory, which resolve but are never scanned twice.
    this.scanned = files;
    this.files = [...files, ...linked.map(([path]) => path)];
    // The real file each linked path reaches: a tree has no symlink for a read to follow.
    this.realPaths = new Map(linked);
    this.fileSet = new Set(this.files);
    this.dirSet = new Set();
    this.byBase = new Map();
    this.dirsByBase = new Map();
    for (const file of this.files) {
      const segments = file.split("/");
      push(this.byBase, segments.at(-1), file);
      for (let i = 1; i < segments.length; i++) {
        const dir = segments.slice(0, i).join("/");
        if (!this.dirSet.has(dir)) {
          this.dirSet.add(dir);
          push(this.dirsByBase, segments[i - 1], dir);
        }
      }
    }
    this.topLevel = new Set(this.files.map((file) => file.split("/")[0]));
    this.siblings = new Map();
    this.headingTargetsByFile = new Map();
    this.glossaries = new Map();
  }

  // The repo at commit or ref `ref` of the clone at `clone`, read with no checkout. `siblings`, by
  // sibling name, `{ clone, ref }`: the clone and the commit or ref each sibling is read at. A
  // sibling it does not name is absent. A commit a clone does not hold throws a MissingRefError.
  // `label`: see the Tree constructor (tree.mjs).
  static at(clone, ref, { siblings = new Map(), label } = {}) {
    return new Repo(clone, clone, {}, { tree: new Tree(clone, ref, label), siblingRefs: siblings });
  }

  static parseConfig(text) {
    if (text === undefined) return { exempt: [], siblings: {}, self: [] };
    const config = parseJsonc(text);
    return {
      exempt: config.exempt ?? [],
      siblings: config.siblings ?? {},
      self: config.self ?? [],
      historyLint: config.historyLint,
      failFileAndNamePointers: config.failFileAndNamePointers,
    };
  }

  // The text of the file at `path`, as scan.mjs `readText` reads one.
  read(path) {
    return this.readAll([path])[0];
  }

  // The text of each file of `paths`. In tree mode it reads them in a few batches of one process.
  readAll(paths) {
    return this.source.readAll(paths.map((path) => this.realPaths.get(path) ?? path));
  }

  // Whether `path` is a symlink: true or false, or, in a checkout, undefined when nothing is there.
  isSymlink(path) {
    return this.source.isSymlink(path);
  }

  // Which paths of `candidates` the repo's ignore rules match. A checkout asks git; a tree-mode
  // Repo reads the `.gitignore` files its tree holds (gitignore.mjs).
  ignored(candidates) {
    return this.source.ignored(candidates);
  }

  // Stops the batch process of this tree-mode Repo and of its siblings.
  close() {
    this.source.close();
    for (const sibling of this.siblings.values()) sibling?.close();
  }

  sibling(name) {
    if (!Object.hasOwn(this.config.siblings, name)) return undefined;
    if (this.siblingRefs) {
      if (!this.siblings.has(name)) {
        const given = this.siblingRefs.get(name);
        this.siblings.set(name, given ? Repo.at(given.clone, given.ref) : null);
      }
      return this.siblings.get(name);
    }
    if (!this.siblings.has(name)) {
      const { paths, clone, named, tree } = this.whereSiblingIsRead(name);
      if (tree === undefined) this.siblings.set(name, clone ? new Repo(clone) : null);
      else {
        const label = named ? `--sibling-tree ${name}=${tree}` : `--clone-at ${clone}=${tree}`;
        if (!clone) throw new SiblingTreeError(`${label}: no clone of ${name} at ${paths.join(" or ")} beside ${this.siblingsBeside}`);
        try {
          this.siblings.set(name, Repo.at(clone, tree, { label }));
        } catch (error) {
          if (error instanceof MissingRefError) throw new SiblingTreeError(`${label}: ${name} holds no tree ${tree} (its clone ${clone})`);
          throw error;
        }
      }
    }
    return this.siblings.get(name);
  }

  // Where the sibling `name` is read: `{ paths, clone, named, tree }`, `paths` its settings' paths,
  // `clone` the first of them that holds a clone, and `tree` the tree it is read at, undefined for
  // its checkout: the tree `siblingTrees` names for it (`named` true), else the one `cloneTrees`
  // names for its clone.
  whereSiblingIsRead(name) {
    const paths = [this.config.siblings[name]].flat();
    const clone = paths.map((path) => resolve(this.siblingsBeside, path)).find((path) => existsSync(join(path, ".git")));
    const named = this.siblingTrees.has(name);
    const tree = named ? this.siblingTrees.get(name) : clone && this.cloneTrees.get(realpathSync(clone));
    return { paths, clone, named, tree };
  }

  // Reads each sibling that `siblingTrees` names, or whose clone `cloneTrees` names, at its tree,
  // before a run starts. A name that is no sibling, or a tree that cannot be read, throws a
  // SiblingTreeError.
  readSiblingTrees() {
    for (const name of this.siblingTrees.keys()) {
      if (!Object.hasOwn(this.config.siblings, name)) {
        throw new SiblingTreeError(`--sibling-tree ${name}: ${name} is no sibling of this repo; its .pointer-check.jsonc names ${this.siblingNames().join(", ") || "none"}`);
      }
      this.sibling(name);
    }
    for (const name of this.siblingNames()) if (this.cloneTrees.size && this.whereSiblingIsRead(name).tree !== undefined) this.sibling(name);
  }

  siblingNames() {
    return Object.keys(this.config.siblings);
  }

  // Every name a prefix before a pointer may give: a sibling's, or this repo's own.
  prefixNames() {
    return [...this.siblingNames(), ...this.config.self];
  }

  resolvePath(path) {
    return this.pathTargets(path).length;
  }

  // What a path pointer lands on: an exact root-relative path (or the extensionless specifier an
  // import resolves) wins outright; otherwise every file or directory the path is a
  // segment-aligned suffix of.
  pathTargets(path) {
    const clean = path.replace(/\/+$/, "");
    if (this.hasExact(path)) return [clean];
    const base = clean.slice(clean.lastIndexOf("/") + 1);
    const suffix = `/${clean}`;
    const files = (this.byBase.get(base) ?? []).filter((file) => file.endsWith(suffix));
    const dirs = (this.dirsByBase.get(base) ?? []).filter((dir) => dir.endsWith(suffix));
    return [...files, ...dirs];
  }

  // What a heading pointer lands on in a Markdown file; a glossary's index adds its headwords.
  // An index's own targets are its group rows, and each ranks as a heading. So a group outranks a
  // term of the same name, as the group's `###` heading did before the index became a table.
  // A group file's own targets are its headings and headwords: a term a definition wraps to open
  // a line mentions the term, and would make its headword ambiguous.
  headingTargets(file) {
    if (!this.headingTargetsByFile.has(file)) {
      const text = this.read(file) ?? "";
      const own = headingTargetsIn(text);
      const glossary = this.glossaryOf(file);
      const targets = glossary
        ? [...own.map((target) => ({ ...target, isHeading: true })), ...glossary.headwords]
        : this.isGlossaryGroup(file)
          ? [...own.filter((target) => target.isHeading), ...headwordTargetsIn(text)]
          : own;
      this.headingTargetsByFile.set(file, targets);
    }
    return this.headingTargetsByFile.get(file);
  }

  // A group file of a glossary: a Markdown file directly in a `glossary/` folder that has a
  // `GLOSSARY.md` beside it (glossaryOf).
  isGlossaryGroup(file) {
    const folder = posix.dirname(file);
    if (posix.basename(folder) !== "glossary" || extensionOf(file) !== "md") return false;
    return this.fileSet.has(posix.join(posix.dirname(folder), "GLOSSARY.md"));
  }

  // The glossary a Markdown file is the index of. A file named `GLOSSARY.md` with a `glossary/`
  // folder beside it is one, and a pointer to it names a term wherever its entry is: its targets
  // are the headwords of each group file directly in that folder, and its Old name list's rows come
  // from `glossary/old-names.json` and each `glossary/old-names/*.json`. Undefined when the file is
  // no glossary's index, or that folder holds no group file.
  glossaryOf(file) {
    if (posix.basename(file) !== "GLOSSARY.md") return undefined;
    if (!this.glossaries.has(file)) {
      const folder = posix.join(posix.dirname(file), "glossary");
      const directlyIn = (dir, path, extension) =>
        path.startsWith(`${dir}/`) && !path.slice(dir.length + 1).includes("/") && extensionOf(path) === extension;
      const groups = this.files.filter((path) => directlyIn(folder, path, "md"));
      const lists = this.files.filter(
        (path) => path === `${folder}/old-names.json` || directlyIn(`${folder}/old-names`, path, "json"),
      );
      const read = (paths) => this.readAll(paths).map((text) => text ?? "");
      this.glossaries.set(
        file,
        groups.length === 0
          ? undefined
          : { headwords: read(groups).flatMap((text) => headwordTargetsIn(text)), oldNames: oldNameRowsIn(read(lists)) },
      );
    }
    return this.glossaries.get(file);
  }

  // An exact root-relative file or directory, or, for an extensionless module specifier, the file
  // an import of it lands on.
  hasExact(path) {
    const clean = path.replace(/\/+$/, "");
    if (clean === "" || this.fileSet.has(clean) || this.dirSet.has(clean)) return true;
    if (extensionOf(clean) || path.endsWith("/")) return false;
    return MODULE_SUFFIXES.some((suffix) => this.fileSet.has(`${clean}${suffix}`));
  }

  // A dot-led name with a second dot (`.spec.ts`) names a file-name suffix as often as a dotfile
  // (`.postcssrc.json`), so any file ending in it counts.
  hasBaseName(name) {
    if (this.byBase.has(name) || this.dirsByBase.has(name)) return true;
    if (!/^\.[^.]+\./.test(name)) return false;
    for (const base of this.byBase.keys()) if (base.endsWith(name)) return true;
    return false;
  }

  // Per code file, the names its code uses (with comments and strings blanked, and, separately,
  // with strings kept), the string literals that are exactly a name, the types it declares, which
  // of them are partial, and what each extends. A name only a comment, a log message or a
  // migration's column string still mentions is gone from code, which is how a rename is caught.
  get names() {
    if (!this._names) {
      const code = [];
      const withStrings = [];
      const literals = [];
      const declares = new Map();
      const partials = new Set();
      const bases = new Map();
      const named = this.scanned.filter((file) => languageOf(file)?.names);
      const texts = this.readAll(named);
      named.forEach((file, at) => {
        const language = languageOf(file);
        const text = texts[at];
        if (text === undefined) return;
        const scanned = language.scan(text);
        const index = code.length;
        code.push(new Set(scanned.code.match(NAME) ?? []));
        withStrings.push(new Set(scanned.withStrings.match(NAME) ?? []));
        literals.push(new Set(scanned.literals));
        for (const match of scanned.code.matchAll(DECLARATION)) push(declares, match[1] ?? match[2], index);
        for (const match of scanned.code.matchAll(PARTIAL)) partials.add(match[1]);
        for (const match of scanned.code.matchAll(HERITAGE)) {
          for (const base of match[2].split(/,|\bextends\b|\bimplements\b/)) {
            const name = base.trim().match(new RegExp(`^${IDENTIFIER}`))?.[0];
            if (name) push(bases, match[1], name);
          }
        }
      });
      this._names = { code, withStrings, literals, declares, partials, bases };
    }
    return this._names;
  }

  // `Type.member`: true when a file declaring the type, or one of ours it extends, uses the member;
  // undefined when the type is not ours at all. A type extending one we do not declare (Spiderly's
  // `BusinessObject<long>`), or a partial one, may get the member from code no tracked file holds,
  // so there it is enough that our code uses the type and the member together somewhere.
  memberOf(type, member, depth = 0) {
    const { code, declares, partials, bases } = this.names;
    const files = declares.get(type);
    if (!files) return undefined;
    if (files.some((file) => code[file].has(member))) return true;
    let unseen = partials.has(type);
    for (const base of depth < MAX_HERITAGE_DEPTH ? (bases.get(type) ?? []) : []) {
      const found = this.memberOf(base, member, depth + 1);
      if (found) return true;
      if (found === undefined) unseen = true;
    }
    return unseen && usedTogether(code, [type, member]);
  }

  // Only the head and its first member are checked: `Category.Products.Any()` goes on into a
  // library's API, which no declaration of ours can vouch for.
  resolveSymbol(text) {
    const [head, member] = text.replace(/\(.*\)$/, "").split(".");
    const { code, withStrings, literals, declares } = this.names;
    if (!member) return Number(declares.has(head) || usedTogether(code, [head]) || usedTogether(literals, [head]));
    return Number(this.memberOf(head, member) ?? usedTogether(withStrings, [head, member]));
  }

  get adrs() {
    if (!this._adrs) {
      this._adrs = new Map();
      for (const file of this.files) {
        const match = /^docs\/adr\/(\d{4})-(.+)\.md$/.exec(file);
        if (match) push(this._adrs, match[1], { file, words: new Set(words(match[2])) });
      }
    }
    return this._adrs;
  }

  // Two ADRs may share a number (ADRs are immutable, so it is never fixed by renumbering); the
  // words around the mention then have to pick one: at least two words of its title that the
  // other titles do not have, and more of them than any other candidate.
  resolveAdr(number, context) {
    const candidates = this.adrs.get(number) ?? [];
    if (candidates.length <= 1) return candidates.length;
    const said = new Set(words(context));
    const scores = candidates.map((candidate) => {
      let score = 0;
      for (const word of candidate.words) {
        if (!said.has(word)) continue;
        if (candidates.every((other) => other === candidate || !other.words.has(word))) score++;
      }
      return score;
    });
    const best = Math.max(...scores);
    return best >= 2 && scores.filter((score) => score === best).length === 1 ? 1 : candidates.length;
  }
}

// The paths that reach a real file through a symlinked directory, each with that file: a tracked
// symlink to a directory in the repo gives the files under its target at its own path, since that
// path works. `links`, each `[link, target]`.
function linkedFiles(files, links) {
  const linked = [];
  for (const [link, target] of links) {
    if (isAbsolute(target)) continue;
    const targetPath = posix.normalize(posix.join(posix.dirname(link), target.split(sep).join("/")));
    if (targetPath.startsWith("..")) continue;
    for (const file of files) {
      if (file.startsWith(`${targetPath}/`)) linked.push([`${link}${file.slice(targetPath.length)}`, file]);
    }
  }
  return linked;
}

function usedTogether(files, names) {
  return files.some((tokens) => names.every((name) => tokens.has(name)));
}

function push(map, key, value) {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}
