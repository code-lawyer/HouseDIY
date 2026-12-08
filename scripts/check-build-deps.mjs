import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";

const root = new URL("../", import.meta.url);
const readJson = (path) =>
  JSON.parse(readFileSync(new URL(path, root), "utf8"));
const manifest = readJson("package.json");
const lock = readJson("package-lock.json");
const { upstream } = readJson("vendor/DEPENDENCIES.json");
const bundledEditorHash = createHash("sha256")
  .update(readFileSync(new URL("vendor/designer.html", root)))
  .digest("hex");
if (bundledEditorHash !== upstream.sha256)
  throw new Error(
    "vendor/designer.html does not match the pinned upstream digest",
  );

for (const name of Object.keys(manifest.devDependencies)) {
  const path = `node_modules/${name}`;
  const expected = lock.packages[path].version;
  let installed;
  try {
    installed = readJson(`${path}/package.json`).version;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (installed !== expected) {
    throw new Error(
      `${name}: found ${installed ?? "no installation"}, expected ${expected} from package-lock.json. Run npm ci before building.`,
    );
  }
}
