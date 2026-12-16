import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const srcDir = path.resolve(path.dirname(__filename), '..', 'src');

function collectRuntimeSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectRuntimeSourceFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.mts') && !entry.name.endsWith('.test.mts') && !entry.name.startsWith('testkit')) {
      out.push(full);
    }
  }
  return out;
}

test('runtime sources contain no external upstream domains, update checks, or unexpected network callers', () => {
  const runtimeFiles = collectRuntimeSourceFiles(srcDir);
  assert.ok(runtimeFiles.length > 10);

  for (const file of runtimeFiles) {
    const rel = path.relative(srcDir, file).replace(/\\/g, '/');
    const text = fs.readFileSync(file, 'utf-8');

    assert.equal(/jinacode\.systems/i.test(text), false, `${rel} must not contain upstream jinacode.systems URLs`);
    assert.equal(/api\.github\.com/i.test(text), false, `${rel} must not poll GitHub APIs`);
    assert.equal(/websiteUrl\s*:/i.test(text), false, `${rel} must not advertise external websiteUrl metadata`);
    assert.equal(/\bfetch\s*\(/.test(text), false, `${rel} must not invoke global fetch() directly`);
    assert.equal(/\b(https?)\.request\s*\(/.test(text) && rel !== 'tally.mts', false, `${rel} must not initiate HTTP requests outside tally.mts`);
  }
});
