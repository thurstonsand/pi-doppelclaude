#!/usr/bin/env node

import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  manifestPaths,
  readJson,
  root,
  siblingDependencies,
  stableVersion,
} from "./release-state.mjs";

const version = process.argv[2];
if (!version || !stableVersion.test(version)) {
  console.error("usage: node scripts/set-release-version.mjs STABLE_SEMVER");
  process.exit(2);
}

for (const path of manifestPaths) {
  const manifest = await readJson(path);
  manifest.version = version;
  for (const name of siblingDependencies(manifest)) manifest.dependencies[name] = version;
  await writeFile(resolve(root, path), `${JSON.stringify(manifest, null, 2)}\n`);
}
