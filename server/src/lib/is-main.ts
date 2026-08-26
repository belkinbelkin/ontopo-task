import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** True when the module was run directly (`tsx src/db/seed.ts`) rather than imported. */
export function isMain(moduleUrl: string): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return moduleUrl === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}
