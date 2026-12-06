import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
test('sealed-store bundle matches the pinned llm-connect and PQBox packages', () => {
  execFileSync(process.execPath, ['scripts/vendor-secrets.mjs', '--check'], { cwd: fileURLToPath(new URL('..', import.meta.url)) });
});
