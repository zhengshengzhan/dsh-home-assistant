import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

function isDshPackage(packageJson) {
  return packageJson?.name === '@deepseek-ai/dsh';
}

/** Resolve the active DSH package without assuming an OS-specific install path. */
export function resolveDshAnchor({ env = process.env, resourcesPath = process.resourcesPath, importerUrl = import.meta.url, readPackage } = {}) {
  const read = readPackage ?? (path => {
    try { return createRequire(importerUrl)(path); } catch { return undefined; }
  });
  const candidates = [];
  if (env.DSH_INSTALL_DIR) candidates.push(join(env.DSH_INSTALL_DIR, 'package.json'));
  if (resourcesPath) candidates.push(join(resourcesPath, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'));
  try {
    const req = createRequire(importerUrl);
    candidates.push(req.resolve('@deepseek-ai/dsh/package.json'));
  } catch { /* A linked local plugin may not be beneath DSH node_modules. */ }

  for (const manifestPath of candidates) {
    const manifest = read(manifestPath);
    if (isDshPackage(manifest)) return dirname(manifestPath);
  }
  throw new Error('Cannot locate the active @deepseek-ai/dsh package. Configure DSH_INSTALL_DIR or install this plugin in the DSH profile.');
}

export function createDshRequire(anchor) {
  return createRequire(join(anchor, 'package.json'));
}
