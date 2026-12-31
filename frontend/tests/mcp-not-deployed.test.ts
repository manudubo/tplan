// @vitest-environment node
// The remote MCP server (tools/mcp-tplan, --http with OAuth 2.1) is not deployed: docs/security/mcp-remoto-runbook.md
// says how it would be, and the owner decides. The audit of 31/12 says "no desplegado"; this keeps that claim true.
// Nothing under deploy/ and no deploy or release workflow may start it, mount it or set its switch.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(__dirname, '../..');

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? files(p) : [p];
  });
}

const DEPLOY = files(join(ROOT, 'deploy'));
const WORKFLOWS = files(join(ROOT, '.github/workflows')).filter((f) => /\.ya?ml$/.test(f));
// Only CI runs its unit tests (node --test tools/mcp-tplan/server.test.mjs); no other workflow names it.
const ONLY_TESTS = /node --test tools\/mcp-tplan\/server\.test\.mjs/;
const MENTION = /mcp-tplan|TPLAN_MCP_|server\.mjs --http/;

describe('the remote MCP server is not deployed', () => {
  it('nothing under deploy/ starts, builds or configures it', () => {
    const hits = DEPLOY.filter((f) => MENTION.test(readFileSync(f, 'utf8'))).map((f) => relative(ROOT, f));
    expect(hits).toEqual([]);
  });

  it('no workflow runs it; the one mention is CI running its unit tests', () => {
    const hits = WORKFLOWS.flatMap((f) => readFileSync(f, 'utf8').split('\n').map((line, i) => ({ f, line, n: i + 1 })))
      .filter(({ line }) => MENTION.test(line) && !ONLY_TESTS.test(line))
      .map(({ f, n, line }) => `${relative(ROOT, f)}:${n} ${line.trim()}`);
    expect(hits).toEqual([]);
  });

  // Off by default without the switch: tools/mcp-tplan/server.test.mjs, 'off by default: without the flag it refuses to start'.
});
