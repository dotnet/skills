import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isMap, isSeq, parseDocument } from "yaml";

export function selectCanaryStimuli(source, names) {
  if (!Array.isArray(names) || names.length < 1 || names.length > 15 ||
      names.some(name => typeof name !== "string" || !name.trim()) ||
      new Set(names).size !== names.length) {
    throw new Error("Canary allowlist must contain 1–15 unique stimulus names");
  }

  const doc = parseDocument(source);
  if (doc.errors.length) throw doc.errors[0];
  const stimuli = doc.get("stimuli");
  if (!isSeq(stimuli)) throw new Error("Expected an eval stimuli sequence");
  stimuli.items = names.map(name => {
    const matches = stimuli.items.filter(item => isMap(item) && item.get("name") === name);
    if (matches.length !== 1) {
      throw new Error(`Canary stimulus ${JSON.stringify(name)} matched ${matches.length} entries`);
    }
    return matches[0];
  });
  return doc.toString();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const evalPath = resolve(process.argv[2]);
  if (realpathSync(evalPath) !== evalPath) {
    throw new Error(`Refusing to rewrite a symlinked eval spec: ${evalPath}`);
  }
  const names = JSON.parse(process.env.CANARY_STIMULI);
  writeFileSync(evalPath, selectCanaryStimuli(readFileSync(evalPath, "utf8"), names));
  console.log(`Selected ${names.length} canary stimuli in ${process.argv[2]}:\n- ${names.join("\n- ")}`);
}
