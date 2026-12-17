// Every top-level block of the Terraform code closes before the next one starts.
//
// Why: on 2026-12-17 a merge (a1641da7) left `variable "agent_token_exchange"` and
// `variable "browser_flow_version"` in terraform/keycloak/variables.tf without their
// closing lines. update.sh only warns when the Keycloak plan fails, so the deploy went
// through and the break surfaced only when the live runbooks ran keycloak-apply.sh.
// This check needs no terraform binary, so it runs everywhere the node tests run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const root = new URL('../..', import.meta.url).pathname;
const TOP = /^(variable|resource|data|output|locals|module|provider|terraform|check|run|moved|import|removed)\b/;

function files(dir) {
  return readdirSync(dir).flatMap((name) => {
    if (name === 'node_modules' || name.startsWith('.terraform')) return [];
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return files(p);
    return /\.(tf|tftest\.hcl)$/.test(name) ? [p] : [];
  });
}

/** Problems in one file: a top-level block that starts inside another, or braces left open at the end. */
export function unclosedBlocks(text) {
  const problems = [];
  let depth = 0;
  let heredoc = null;
  text.split('\n').forEach((line, i) => {
    if (heredoc) {
      if (line.trim() === heredoc) heredoc = null;
      return;
    }
    const start = line.match(/<<-?([A-Z_]+)\s*$/);
    const code = line.replace(/"(\\.|[^"\\])*"/g, '""').replace(/(#|\/\/).*$/, '');
    if (TOP.test(line) && depth !== 0) problems.push(`line ${i + 1} starts a block inside another`);
    depth += (code.match(/{/g) ?? []).length - (code.match(/}/g) ?? []).length;
    if (start) heredoc = start[1];
  });
  if (depth !== 0) problems.push(`${depth} brace(s) left open at the end`);
  return problems;
}

test('the checker catches the 2026-12-17 break', () => {
  const broken = 'variable "a" {\n  description = "x"\nvariable "b" {\n  type = bool\n}\n';
  assert.deepEqual(unclosedBlocks(broken), ['line 3 starts a block inside another', '1 brace(s) left open at the end']);
  assert.deepEqual(unclosedBlocks('variable "a" {\n  description = "has { and } inside"\n}\n'), []);
});

test('every Terraform file closes its blocks', () => {
  const tf = files(join(root, 'terraform'));
  assert.ok(tf.length > 10, 'found the Terraform files');
  const bad = tf.flatMap((f) => unclosedBlocks(readFileSync(f, 'utf8')).map((p) => `${relative(root, f)}: ${p}`));
  assert.deepEqual(bad, []);
});
