// The ignore rules of a tree's own `.gitignore` files, matched as git matches them. A tree-mode
// Repo (tree.mjs) needs them: `git check-ignore` reads rules only from a working tree. A checkout
// asks git itself (repo.mjs).
//
// It covers each form a `.gitignore` line may take: a comment, `!` negation, a trailing `/` for a
// directory only, a pattern anchored by a `/` in it, `*`, `?`, `[...]` and `**`. It leaves out
// `.git/info/exclude` and `core.excludesFile`: they are one clone's, and no commit holds them.

// `files`, each `{ path, text }`: a `.gitignore` file's path and its text. Returns whether a path
// is ignored; a path ending in `/` names a directory.
export function gitignoreMatcher(files) {
  const rules = files
    .map(({ path, text }) => ({
      dir: path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "",
      patterns: text.split("\n").map(patternOf).filter(Boolean),
    }))
    .sort((a, b) => b.dir.split("/").length - a.dir.split("/").length || (a.dir < b.dir ? -1 : 1));
  return (path) => {
    const isDir = path.endsWith("/");
    const clean = path.replace(/\/+$/, "");
    // A deeper file wins over a shallower one, and a later line over an earlier one.
    for (const { dir, patterns } of rules) {
      if (dir !== "" && !clean.startsWith(`${dir}/`)) continue;
      const relative = dir === "" ? clean : clean.slice(dir.length + 1);
      const base = relative.slice(relative.lastIndexOf("/") + 1);
      for (let i = patterns.length - 1; i >= 0; i--) {
        const pattern = patterns[i];
        if (pattern.dirOnly && !isDir) continue;
        // git matches a directory with its slash too, so `logs/**` ignores `logs/` itself.
        const hit = pattern.anchored ? pattern.regex.test(relative) || (isDir && pattern.regex.test(`${relative}/`)) : pattern.regex.test(base);
        if (hit) return !pattern.negated;
      }
    }
    return false;
  };
}

function patternOf(line) {
  let text = line.replace(/\r$/, "");
  // Trailing spaces go, unless a backslash keeps the last one.
  text = text.replace(/(?<!\\)\s+$/, "");
  if (text === "" || text.startsWith("#")) return undefined;
  const negated = text.startsWith("!");
  if (negated) text = text.slice(1);
  else if (text.startsWith("\\!") || text.startsWith("\\#")) text = text.slice(1);
  const dirOnly = text.endsWith("/");
  if (dirOnly) text = text.slice(0, -1);
  const anchored = text.includes("/");
  if (text.startsWith("/")) text = text.slice(1);
  if (text === "") return undefined;
  return { negated, dirOnly, anchored, regex: new RegExp(`^${globToRegex(text)}$`) };
}

const SPECIAL = /[.+^${}()|[\]\\/]/;

function globToRegex(glob) {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i];
    if (char === "\\" && i + 1 < glob.length) {
      out += escape(glob[++i]);
    } else if (char === "*") {
      const double = glob[i + 1] === "*";
      const atStart = i === 0 || glob[i - 1] === "/";
      const end = i + 2;
      if (double && atStart && glob[end] === "/") {
        // `**/`: any number of directories, none included.
        out += "(?:.*/)?";
        i = end;
      } else if (double && atStart && end === glob.length) {
        // `/**`: everything inside.
        out += ".*";
        i = end - 1;
      } else {
        out += "[^/]*";
        while (glob[i + 1] === "*") i++;
      }
    } else if (char === "?") {
      out += "[^/]";
    } else if (char === "[") {
      const close = classEnd(glob, i);
      if (close === -1) out += "\\[";
      else {
        let body = glob.slice(i + 1, close);
        const negated = body.startsWith("!") || body.startsWith("^");
        if (negated) body = body.slice(1);
        const inner = body.replace(/\\(.)/g, "$1").replace(/[\\\]^[]/g, "\\$&");
        out += negated ? `[^/${inner}]` : `(?!/)[${inner}]`;
        i = close;
      }
    } else out += escape(char);
  }
  return out;
}

// Where a `[` class closes: a `]` right after `[` or `[!` is a member, not the end.
function classEnd(glob, open) {
  let i = open + 1;
  if (glob[i] === "!" || glob[i] === "^") i++;
  if (glob[i] === "]") i++;
  for (; i < glob.length; i++) {
    if (glob[i] === "\\") i++;
    else if (glob[i] === "]") return i;
  }
  return -1;
}

function escape(char) {
  return SPECIAL.test(char) ? `\\${char}` : char;
}
