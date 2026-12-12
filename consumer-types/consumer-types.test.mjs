// Pins the Consumer types module at its two calls, check and refresh. Each test builds a fixture
// consumer as a real git repo in a temp folder: a manifest, a TypeScript file that reads the API's
// types, and the pinned tsc as its type check. A test asserts the findings or the written types.
//
//   node --test consumer-types/consumer-types.test.mjs

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { check, installPins, MANIFEST, PINS, refresh, RENAME_RULE } from "./consumer-types.mjs";

const CLI = fileURLToPath(new URL("./consumer-types.mjs", import.meta.url));

// Each temp folder a test makes, removed once the file's tests end.
const made = [];
after(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

installPins();
const TSC = join(PINS, "node_modules", "typescript", "bin", "tsc");

const brand = (fields) => ({ type: "object", required: Object.keys(fields), properties: Object.fromEntries(Object.entries(fields).map(([name, type]) => [name, { type }])) });
const listBrands = (mark = {}) => ({
  ...mark,
  responses: { 200: { description: "OK", content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/Brand" } } } } } },
});

/** A description of the brands API: `/api/Brands` (unless `routes` drops it) and the `Brand` schema with `fields`. */
function description({ fields = { id: "integer", name: "string" }, routes = { "/api/Brands": { get: listBrands() } } } = {}) {
  return JSON.stringify({ openapi: "3.0.1", info: { title: "Brands", version: "v1" }, paths: routes, components: { schemas: { Brand: brand(fields) } } });
}

const READER = `import type { components, paths } from "./api";
type Brand = components["schemas"]["Brand"];
export const nameOf = (brand: Brand): string => brand.name;
export type ListBrands = paths["/api/Brands"]["get"];
`;

// A fixed identity, and no signing, so a person's global git config never fails a fixture's commit.
const IDENTITY = ["-c", "user.email=test@example.com", "-c", "user.name=Test", "-c", "commit.gpgsign=false"];

function git(dir, ...args) {
  const result = spawnSync("git", [...IDENTITY, ...args], { cwd: dir, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function write(dir, files) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

/** A git repo holding `files`, committed on `main`. */
function repo(files) {
  const dir = mkdtempSync(join(tmpdir(), "consumer-types-test-"));
  made.push(dir);
  git(dir, "init", "--quiet", "--initial-branch=main");
  write(dir, files);
  git(dir, "add", "--all");
  git(dir, "commit", "--quiet", "--message", "fixture");
  return dir;
}

/** A fixture consumer whose src/read.ts reads `Brand.name` and `/api/Brands`, with `manifest` merged over a one-ref manifest. */
function consumer(manifest = {}) {
  return repo({
    [MANIFEST]: JSON.stringify({
      refs: ["main"],
      typeCheck: `node ${JSON.stringify(TSC)} --project tsconfig.json --pretty false`,
      types: [{ description: "openapi/api.json", path: "src/api.ts" }],
      ...manifest,
    }),
    "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true, noEmit: true, module: "esnext", moduleResolution: "bundler", target: "es2022" }, include: ["src"] }),
    "src/api.ts": "export {};\n",
    "src/read.ts": READER,
  });
}

test("a description that no manifest names is not checked", async () => {
  // A type check that always fails, so a check that ran would give a finding.
  const dir = consumer({ typeCheck: "exit 1" });

  const findings = await check({ "openapi/other.json": description({ fields: { id: "integer" } }) }, [{ repo: "shop", dir }]);

  assert.deepEqual(findings, []);
});

test("an added field gives no finding", async () => {
  const dir = consumer();

  const findings = await check({ "openapi/api.json": description({ fields: { id: "integer", name: "string", slug: "string" } }) }, [{ repo: "shop", dir }]);

  assert.deepEqual(findings, []);
});

test("a renamed field that a consumer reads gives one finding with its file, line and field", async () => {
  const dir = consumer();

  const findings = await check({ "openapi/api.json": description({ fields: { id: "integer", title: "string" } }) }, [{ repo: "shop", dir }]);

  assert.equal(findings.length, 1, JSON.stringify(findings));
  const [{ message, ...where }] = findings;
  assert.deepEqual(where, { repo: "shop", ref: "main", file: "src/read.ts", line: 3, field: "name" });
  assert.match(message, /^TS2339: Property 'name' does not exist/);
});

test("a removed route that a consumer calls gives one finding", async () => {
  const dir = consumer();

  const findings = await check({ "openapi/api.json": description({ routes: { "/api/Categories": { get: listBrands() } } }) }, [{ repo: "shop", dir }]);

  assert.equal(findings.length, 1, JSON.stringify(findings));
  const [{ message, ...where }] = findings;
  assert.deepEqual(where, { repo: "shop", ref: "main", file: "src/read.ts", line: 4, field: "/api/Brands" });
});

test("a consumer with two refs gives findings for each ref", async () => {
  const dir = consumer({ refs: ["main", "next"] });
  git(dir, "branch", "next");

  const findings = await check({ "openapi/api.json": description({ fields: { id: "integer", title: "string" } }) }, [{ repo: "shop", dir }]);

  assert.deepEqual(
    findings.map(({ ref, file, field }) => ({ ref, file, field })),
    [
      { ref: "main", file: "src/read.ts", field: "name" },
      { ref: "next", file: "src/read.ts", field: "name" },
    ],
  );
});

test("a check leaves the consumer's clone as it was", async () => {
  const dir = consumer();

  await check({ "openapi/api.json": description({ fields: { id: "integer", title: "string" } }) }, [{ repo: "shop", dir }]);

  assert.equal(readFileSync(join(dir, "src/api.ts"), "utf8"), "export {};\n");
  assert.equal(git(dir, "worktree", "list").split("\n").length, 1);
});

/** An API's repo holding the description `text`, and the commit that holds it. */
function provider(text) {
  const dir = repo({ "openapi/api.json": text });
  return { dir, sha: git(dir, "rev-parse", "HEAD") };
}

test("a types file with the x-browser-callable filter holds only the marked operations", async () => {
  const routes = { "/api/Brands": { get: listBrands({ "x-browser-callable": true }) }, "/api/Secrets": { get: listBrands() } };
  const api = provider(description({ routes }));
  const dir = consumer({
    types: [
      { description: "openapi/api.json", path: "src/api.ts" },
      { description: "openapi/api.json", path: "src/api-browser.ts", filter: { withExtension: "x-browser-callable" } },
    ],
  });

  await refresh(api.sha, [{ repo: "shop", dir }], { provider: api.dir });

  const browser = readFileSync(join(dir, "src/api-browser.ts"), "utf8");
  assert.match(browser, /"\/api\/Brands": \{/);
  assert.doesNotMatch(browser, /\/api\/Secrets/);
  assert.match(readFileSync(join(dir, "src/api.ts"), "utf8"), /"\/api\/Secrets": \{/);
});

test("a description with no operation that carries a filter's mark leaves that types file as it is", async () => {
  // A description whose operations carry no x-browser-callable mark: the browser types would hold no path.
  const api = provider(description());
  const dir = consumer({
    types: [
      { description: "openapi/api.json", path: "src/api.ts" },
      { description: "openapi/api.json", path: "src/api-browser.ts", filter: { withExtension: "x-browser-callable" } },
    ],
  });
  write(dir, { "src/api-browser.ts": "// the browser types of before\n" });

  assert.deepEqual(await refresh(api.sha, [{ repo: "shop", dir }], { provider: api.dir }), [{ repo: "shop", files: ["src/api.ts"] }]);

  assert.equal(readFileSync(join(dir, "src/api-browser.ts"), "utf8"), "// the browser types of before\n");
});

test("a types file with a path prefix filter holds every other path", async () => {
  const routes = { "/api/Brands": { get: listBrands() }, "/api/Storefront/Brands": { get: listBrands() } };
  const api = provider(description({ routes }));
  const dir = consumer({ types: [{ description: "openapi/api.json", path: "src/api.ts", filter: { withoutPathPrefix: "/api/Storefront/" } }] });

  await refresh(api.sha, [{ repo: "shop", dir }], { provider: api.dir });

  const types = readFileSync(join(dir, "src/api.ts"), "utf8");
  assert.match(types, /"\/api\/Brands": \{/);
  assert.doesNotMatch(types, /"\/api\/Storefront\/Brands"/);
});

test("refresh with a changed description writes new types and names the consumer; with an unchanged one it writes nothing", async () => {
  const api = provider(description());
  const dir = consumer();

  assert.deepEqual(await refresh(api.sha, [{ repo: "shop", dir }], { provider: api.dir }), [{ repo: "shop", files: ["src/api.ts"] }]);
  assert.match(readFileSync(join(dir, "src/api.ts"), "utf8"), /name: string;/);
  git(dir, "commit", "--quiet", "--all", "--message", "types");

  assert.deepEqual(await refresh(api.sha, [{ repo: "shop", dir }], { provider: api.dir }), []);
  assert.equal(git(dir, "status", "--porcelain"), "");

  write(api.dir, { "openapi/api.json": description({ fields: { id: "integer", name: "string", slug: "string" } }) });
  git(api.dir, "commit", "--quiet", "--all", "--message", "slug");
  const changed = git(api.dir, "rev-parse", "HEAD");

  assert.deepEqual(await refresh(changed, [{ repo: "shop", dir }], { provider: api.dir }), [{ repo: "shop", files: ["src/api.ts"] }]);
  assert.match(readFileSync(join(dir, "src/api.ts"), "utf8"), /slug: string;/);
});

test("a ref's own manifest decides what is checked at that ref", async () => {
  // The clone names another description; the ref "next" names this one, its types in a folder the
  // ref does not hold yet.
  const dir = consumer({ refs: ["main", "next"], types: [{ description: "openapi/other.json", path: "src/api.ts" }] });
  git(dir, "checkout", "--quiet", "-b", "next");
  write(dir, {
    [MANIFEST]: JSON.stringify({
      refs: ["next"],
      typeCheck: `node ${JSON.stringify(TSC)} --project tsconfig.json --pretty false`,
      types: [{ description: "openapi/api.json", path: "src/generated/api.ts" }],
    }),
    "src/read.ts": READER.replace('"./api"', '"./generated/api"'),
  });
  git(dir, "commit", "--quiet", "--all", "--message", "types move");
  git(dir, "checkout", "--quiet", "main");

  const findings = await check({ "openapi/api.json": description({ fields: { id: "integer", title: "string" } }) }, [{ repo: "shop", dir }]);

  assert.deepEqual(
    findings.map(({ ref, file, field }) => ({ ref, file, field })),
    [{ ref: "next", file: "src/read.ts", field: "name" }],
  );
});

test("a diagnostic under a turbo prefix names its file from the repo's root", async () => {
  const printed = "web:typecheck: src/read.ts(3,58): error TS2339: Property 'name' does not exist on type '{ id: number; }'.";
  const dir = consumer({ typeCheck: `echo ${JSON.stringify(printed)}; exit 2` });
  write(dir, { "apps/web/package.json": JSON.stringify({ name: "web" }) });
  git(dir, "add", "--all");
  git(dir, "commit", "--quiet", "--message", "workspace");

  const findings = await check({ "openapi/api.json": description() }, [{ repo: "shop", dir }]);

  assert.deepEqual(
    findings.map(({ file, line, field }) => ({ file, line, field })),
    [{ file: "apps/web/src/read.ts", line: 3, field: "name" }],
  );
});

test("a failed type check that prints no diagnostic is one finding of no file, holding its output", async () => {
  const dir = consumer({ typeCheck: `echo 'Command "typecheck" not found'; exit 1` });

  const findings = await check({ "openapi/api.json": description() }, [{ repo: "shop", dir }]);

  assert.deepEqual(findings, [{ repo: "shop", ref: "main", file: null, line: null, field: null, message: 'Command "typecheck" not found' }]);
});

/** The CLI run with `args`: its exit code and what it printed. */
function cli(...args) {
  const result = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });
  return { status: result.status, out: result.stdout + result.stderr };
}

test("the check command prints each finding and the rename rule, and exits 1", () => {
  const api = provider(description({ fields: { id: "integer", title: "string" } }));
  const dir = consumer();

  const { status, out } = cli("check", "--provider", api.dir, `shop=${dir}`);

  assert.equal(status, 1, out);
  assert.match(out, /^shop main src\/read\.ts:3 name\n  TS2339: Property 'name' does not exist/);
  assert.ok(out.endsWith(`\n${RENAME_RULE}\n`), out);
});

test("a bad manifest stops the command with exit 2, naming what is wrong", () => {
  const api = provider(description());
  const dir = consumer({ refs: [] });

  const { status, out } = cli("check", "--provider", api.dir, `shop=${dir}`);

  assert.equal(status, 2, out);
  assert.match(out, /consumer-types\.json: "refs" is a list of one or more ref names/);
});

test("a consumer given with its refs is checked at those refs, whatever its working tree holds", async () => {
  // The working tree lost its manifest, as a Merge queue checks clone made before the manifest
  // keeps the working tree of its day; the ref "main" holds the manifest.
  const dir = consumer();
  rmSync(join(dir, MANIFEST));

  const findings = await check({ "openapi/api.json": description({ fields: { id: "integer", title: "string" } }) }, [{ repo: "shop", dir, refs: ["main"] }]);

  assert.deepEqual(
    findings.map(({ ref, file, line, field }) => ({ ref, file, line, field })),
    [{ ref: "main", file: "src/read.ts", line: 3, field: "name" }],
  );
});

test("a ref with no manifest, of a consumer given with its refs, is not checked", async () => {
  const dir = consumer();
  git(dir, "checkout", "--quiet", "--orphan", "bare");
  git(dir, "rm", "--quiet", "-r", "--force", ".");
  write(dir, { "README.md": "no manifest\n" });
  git(dir, "add", "--all");
  git(dir, "commit", "--quiet", "--message", "no manifest");
  git(dir, "checkout", "--quiet", "main");

  const findings = await check({ "openapi/api.json": description({ fields: { id: "integer", title: "string" } }) }, [{ repo: "shop", dir, refs: ["bare"] }]);

  assert.deepEqual(findings, []);
});

test("the check command reads the refs after a consumer's @, and the descriptions their manifests name", () => {
  const api = provider(description({ fields: { id: "integer", title: "string" } }));
  const dir = consumer();
  rmSync(join(dir, MANIFEST));

  const { status, out } = cli("check", "--provider", api.dir, `shop=${dir}@main`);

  assert.equal(status, 1, out);
  assert.match(out, /^shop main src\/read\.ts:3 name\n/);
});

test("the check command refuses a consumer whose @ names no ref", () => {
  const api = provider(description());
  const dir = consumer();

  const { status, out } = cli("check", "--provider", api.dir, `shop=${dir}@`);

  assert.equal(status, 2, out);
  assert.match(out, /names no ref after its @/);
});
