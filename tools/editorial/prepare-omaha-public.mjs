import { createHash } from "node:crypto";
import { writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve, relative, isAbsolute } from "node:path";
import assert from "node:assert/strict";
const url = "https://dday-audioguide-testv1.omaha-beach.workers.dev/";
const dir = process.env.DDAY_OUT;
assert(dir && isAbsolute(dir) && relative(process.cwd(), resolve(dir)).startsWith(".."), "Indiquer DDAY_OUT hors du dépôt");
const get = async (path) => {
  const r = await fetch(url + path, { redirect: "error" });
  assert.equal(r.status, 200);
  return r.text();
};
const hash = (text, algo = "sha256") => createHash(algo).update(text).digest("hex");
const originalJs = "assets/index-C1rbBnnq.js";
const [js, html, sw] = await Promise.all([get(originalJs), get(""), get("sw.js")]);
const shellName = sw.match(/offline-shell-worker-[a-f0-9]{64}\.js/)[0];
const shell = await get(shellName);
const revision = shellName.match(/[a-f0-9]{64}/)[0];
const previous = sw.match(/url:"index.html",revision:"([a-f0-9]{32})"/)[1];
assert.equal(hash(html, "md5"), previous);
assert(html.includes(revision) && shell.includes(revision) && shell.includes(previous));
const old = js.match(/https:\/\/dday-editorial-testv1\.brandonbudia19\.workers\.dev\/connexion/)[0];
const target = "https://dday-editorial-testv1.omaha-beach.workers.dev/connexion";
assert.equal(js.split(old).length, 2);
const updatedJs = js.replace(old, target);
assert.equal(updatedJs.replace(target, old), js);
const nextJs = "assets/index-" + hash(updatedJs).slice(0, 16) + ".js";
const nextRev = hash(JSON.stringify([revision, nextJs, target]));
const nextShell = "offline-shell-worker-" + nextRev + ".js";
const updatedHtml = html.replaceAll(originalJs, nextJs).replaceAll(revision, nextRev);
const newIndexHash = hash(updatedHtml, "md5");
const transform = (text) => text.replaceAll(originalJs, nextJs).replaceAll(revision, nextRev).replaceAll(previous, newIndexHash);
const files = [["index.html", html, "index.html", updatedHtml], ["sw.js", sw, "sw.js", transform(sw)], [originalJs, js, nextJs, updatedJs], [shellName, shell, nextShell, transform(shell)]];
const result = [];
for (const [before, source, after, updated] of files) {
  assert(!updated.includes("brandonbudia19.workers.dev") && !updated.includes(originalJs) && !updated.includes(revision));
  for (const [folder, path, data] of [["original", before, source], ["correctif", after, updated]]) {
    const out = join(dir, folder);
    mkdirSync(join(out, "assets"), { recursive: true });
    writeFileSync(join(out, path), data, { flag: "wx" });
  }
  result.push({ before, after, original: hash(source), corrected: hash(updated) });
}
const catalogue = JSON.parse(readFileSync("src/data/media-catalog.json", "utf8")).audio;
assert.equal(Object.keys(catalogue).length, 7);
assert(Object.values(catalogue).every((language) => Object.keys(language).length === 22));
console.log("4 fichiers préparés, 154 identités historiques, aucune publication");
writeFileSync(join(dir, "proof.json"), JSON.stringify(result, null, 2), { flag: "wx" });
