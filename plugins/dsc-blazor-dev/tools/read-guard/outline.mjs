#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { brotliDecompressSync } from "node:zlib";

const MAX = 40;
const MIN_NODE_MAJOR = 20;
const EXIT_USAGE = 2;
const EXIT_OLD_NODE = 3;
const EXIT_NO_ASSET = 4;
const here = path.dirname(fileURLToPath(import.meta.url));
const ASSET_DIRS = [path.join(here, "vendor"), path.join(here, "..", "al-lint")];

/** First existing copy of an asset: vendor/ next to this script, then ../al-lint/ (bc-dev). */
function asset(name) {
  for (const dir of ASSET_DIRS) {
    const p = path.join(dir, name);
    if (existsSync(p)) return p;
  }
  return null;
}

/** Grammar wasm bytes, from <name>.wasm.br (brotli) or a plain <name>.wasm. */
function grammarBytes(name) {
  const br = asset(`${name}.wasm.br`);
  if (br) return brotliDecompressSync(readFileSync(br));
  const raw = asset(`${name}.wasm`);
  return raw ? readFileSync(raw) : null;
}

const squash = (s) => s.replace(/\s+/g, " ").trim();
const cut = (s) => (s.length <= 60 ? s : s.slice(0, 57) + "...");
const firstLine = (n) => squash(n.text.split("\n", 1)[0].replace(/\{.*$/, ""));
const named = (n, ...types) => n.namedChildren.find((c) => types.includes(c.type));
const nameOf = (n) => {
  const id = named(n, "identifier", "quoted_identifier");
  return id ? id.text : "";
};

const AL_OBJECTS = new Set(
  ("table tableextension page pageextension pagecustomization codeunit report reportextension " +
    "query xmlport enum enumextension interface permissionset permissionsetextension profile " +
    "profileextension controladdin entitlement dotnet").split(" ").map((t) => `${t}_declaration`));
const AL_ACTIONS = new Set(["action_declaration", "customaction_declaration",
  "fileuploadaction_declaration", "systemaction_declaration"]);

/** [rank, label] of an AL node worth listing, or null. */
function alEntry(n) {
  const t = n.type;
  if (AL_OBJECTS.has(t)) return [0, firstLine(n)];
  if (t === "procedure" || t === "interface_procedure") return [1, squash(n.text.split("(", 1)[0])];
  if (t === "trigger_declaration") return [1, `trigger ${nameOf(n)}`.trim()];
  if (AL_ACTIONS.has(t)) return [2, `action(${nameOf(n)})`];
  if (t === "field_declaration") {
    const no = named(n, "integer");
    return [3, `field(${no ? no.text + "; " : ""}${nameOf(n)})`];
  }
  if (t === "page_field") return [3, `field(${nameOf(n)})`];
  return null;
}

const CS_TYPES = { class_declaration: "class", record_declaration: "record",
  struct_declaration: "struct", interface_declaration: "interface", enum_declaration: "enum",
  delegate_declaration: "delegate" };
const CS_METHODS = new Set(["method_declaration", "constructor_declaration",
  "destructor_declaration", "local_function_statement"]);
const CS_OPERATORS = new Set(["operator_declaration", "conversion_operator_declaration"]);

/** [rank, label] of a C# node worth listing, or null. */
function csEntry(n) {
  const t = n.type;
  const name = n.childForFieldName("name");
  if (t in CS_TYPES && name) return [0, `${CS_TYPES[t]} ${name.text}`];
  if (CS_METHODS.has(t) && name) return [1, `${name.text}()`];
  if (CS_OPERATORS.has(t)) return [1, squash(n.text.split("(", 1)[0]).replace(/^.*?\boperator\b/, "operator")];
  if (t === "property_declaration" && name) return [2, `property ${name.text}`];
  if (t === "indexer_declaration") return [2, "this[]"];
  return null;
}

const LANGS = { al: ["tree-sitter-al", alEntry], c_sharp: ["tree-sitter-c_sharp", csEntry] };

/**
 * Tree-sitter outline of one source file for the read-guard (read_guard.py).
 * Usage: node outline.mjs <al|c_sharp> <file>.
 * Prints {"entries": [[label, startLine, endLine], ...]} in file order, at most MAX entries;
 * when there are more, object/type headers and procedures/methods are kept before actions,
 * properties and fields. Exits 2 on bad arguments, 3 on Node older than 20, 4 when an asset is
 * missing; read_guard.py falls back to its regex outline on any non-zero exit or a timeout.
 * Assets: web-tree-sitter.js (ESM loader), web-tree-sitter.wasm and <grammar>.wasm.br, looked up
 * in vendor/ and then ../al-lint/. No npm install. Provenance in vendor/SOURCE.
 */
async function main() {
  if (Number(process.versions.node.split(".")[0]) < MIN_NODE_MAJOR) process.exit(EXIT_OLD_NODE);
  const [lang, file] = process.argv.slice(2);
  const spec = LANGS[lang];
  if (!spec || !file) process.exit(EXIT_USAGE);
  const loader = asset("web-tree-sitter.js");
  const runtime = asset("web-tree-sitter.wasm");
  const grammar = grammarBytes(spec[0]);
  if (!loader || !runtime || !grammar) process.exit(EXIT_NO_ASSET);
  const { Parser, Language } = await import(pathToFileURL(loader).href);
  await Parser.init({ locateFile: () => runtime });
  const parser = new Parser();
  parser.setLanguage(await Language.load(grammar));
  const tree = parser.parse(readFileSync(file, "utf8").replace(/^﻿/, ""));
  const hits = [];
  const stack = [tree.rootNode];
  while (stack.length) {
    const n = stack.pop();
    const e = spec[1](n);
    if (e) hits.push([e[0], n.startPosition.row + 1, n.endPosition.row + 1, cut(e[1])]);
    for (let i = n.namedChildCount - 1; i >= 0; i--) stack.push(n.namedChild(i));
  }
  const kept = hits.sort((a, b) => a[0] - b[0] || a[1] - b[1]).slice(0, MAX)
    .sort((a, b) => a[1] - b[1]);
  process.stdout.write(JSON.stringify({ entries: kept.map((h) => [h[3], h[1], h[2]]) }));
}

await main();
