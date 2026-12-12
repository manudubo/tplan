// @vitest-environment node
// IDP-03 / AI-10 (audit 2026-12-12): the SPA's access token should carry only the `account` client roles that the SPA's own
// Account REST calls need. terraform/keycloak/account-roles-v2.tf prepares v2 (account/view-profile alone, off by default);
// terraform/keycloak/tests/account-roles-v2.tftest.hcl checks the plan in CI. This file guards the same rules without
// Terraform: (1) the only Account REST call of the SPA is a GET of /account/credentials, which Keycloak answers with
// view-profile (a new call, or a write, would need manage-account and must update v2 first); (2) the v2 objects are gated
// off by default and map no role beyond view-profile; (3) v1 never maps more than manage-account and view-profile.
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'fs';
import { join, resolve } from 'path';

const ROOT = resolve(__dirname, '../..');
const TF = join(ROOT, 'terraform/keycloak');
const read = (p: string) => readFileSync(p, 'utf8');

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.ts$/.test(name) && !/\.test\.ts$/.test(name)) out.push(p);
  }
  return out;
}

/** The text of `<kind> "<type>" "<name>" { ... }` up to its closing brace at column 0. */
function block(src: string, kind: 'resource' | 'data' | 'variable', type: string, name?: string): string {
  const head = name ? `${kind} "${type}" "${name}" {` : `${kind} "${type}" {`;
  const start = src.indexOf(head);
  expect(start, `${head} not found`).toBeGreaterThanOrEqual(0);
  const end = src.indexOf('\n}', start);
  return src.slice(start, end + 2);
}

describe('IDP-03 v2: the SPA token carries only the account roles its Account REST calls need', () => {
  it('the SPA calls the Account REST API only to GET /account/credentials (view-profile is enough for that)', () => {
    const calls: Array<{ file: string; path: string; method: string }> = [];
    for (const file of walk(join(ROOT, 'frontend/src'))) {
      const src = read(file);
      for (const m of src.matchAll(/realms\/\$\{[^}]+\}\/account([\w/-]*)/g)) {
        const at = m.index ?? 0;
        const fetchAt = src.lastIndexOf('fetch(', at);
        const window = src.slice(fetchAt, at + 400);
        const method = /method\s*:\s*['"`](\w+)/.exec(window)?.[1]?.toUpperCase() ?? 'GET';
        calls.push({ file: file.slice(ROOT.length + 1), path: `/account${m[1]}`, method });
      }
    }
    expect(calls.length, 'the profile page and the passkey campaign list passkeys').toBeGreaterThanOrEqual(2);
    for (const c of calls) {
      expect(`${c.method} ${c.path}`, `${c.file}: a new Account REST call needs its role checked in account-roles-v2.tf`).toBe('GET /account/credentials');
    }
  });

  it('v2 is off by default and maps view-profile alone', () => {
    const vars = read(join(TF, 'variables.tf'));
    expect(block(vars, 'variable', 'frontend_account_scope_v2')).toMatch(/default\s*=\s*false/);
    expect(block(vars, 'variable', 'frontend_account_roles')).toMatch(/default\s*=\s*"v1"/);

    const v2 = read(join(TF, 'account-roles-v2.tf'));
    expect(v2).toMatch(/frontend_account_v2_roles\s*=\s*\["view-profile"\]/);
    expect(v2).toMatch(/frontend_account_v2_active\s*=\s*var\.frontend_account_roles == "v2"/);
    expect(block(v2, 'resource', 'keycloak_openid_client_scope', 'frontend_account_v2')).toMatch(/count\s*=\s*var\.frontend_account_scope_v2 \? 1 : 0/);
    expect(block(v2, 'data', 'keycloak_role', 'account_v2')).toMatch(
      /for_each\s*=\s*var\.frontend_account_scope_v2 \? toset\(local\.frontend_account_v2_roles\) : toset\(\[\]\)/,
    );
    const mapper = block(v2, 'resource', 'keycloak_generic_role_mapper', 'frontend_account_v2');
    expect(mapper).toMatch(/for_each\s*=\s*data\.keycloak_role\.account_v2\n/);
    expect(mapper).toMatch(/client_scope_id\s*=\s*keycloak_openid_client_scope\.frontend_account_v2\[0\]\.id/);
    expect(mapper, 'the v2 mapping hangs on the scope, not on a client').not.toMatch(/\bclient_id\s*=/);
  });

  it('only the SPA client attaches the v2 scope, as a default scope and only on the pointer', () => {
    const refs: string[] = [];
    for (const name of readdirSync(TF).filter((n) => n.endsWith('.tf'))) {
      if (read(join(TF, name)).includes('keycloak_openid_client_scope.frontend_account_v2')) refs.push(name);
    }
    expect(refs.sort()).toEqual(['account-roles-v2.tf', 'client-policies.tf']);
    const defaults = block(read(join(TF, 'client-policies.tf')), 'resource', 'keycloak_openid_client_default_scopes', 'japan_trip_frontend');
    expect(defaults).toMatch(/client_id\s*=\s*keycloak_openid_client\.japan_trip_frontend\.id/);
    expect(defaults).toMatch(/local\.frontend_account_v2_active \? keycloak_openid_client_scope\.frontend_account_v2\[\*\]\.name : \[\]/);
    expect(read(join(TF, 'main.tf')), 'never an optional scope of the SPA').toMatch(/optional_scopes = \[\]/);
  });

  it('v1 maps at most manage-account and view-profile, and goes when the pointer is on v2', () => {
    const cp = read(join(TF, 'client-policies.tf'));
    expect(block(cp, 'data', 'keycloak_role', 'account_role')).toMatch(/toset\(\["manage-account", "view-profile"\]\)/);
    expect(block(cp, 'resource', 'keycloak_generic_role_mapper', 'frontend_scope_account_role')).toMatch(
      /for_each = \{ for name, role in data\.keycloak_role\.account_role : name => role if !local\.frontend_account_v2_active \}/,
    );
    expect(block(read(join(TF, 'main.tf')), 'resource', 'keycloak_openid_client', 'japan_trip_frontend')).toMatch(
      /var\.frontend_account_roles == "v1" \|\| \(var\.frontend_account_scope_v2 && var\.frontend_dedicated_scope && !var\.frontend_full_scope_allowed\)/,
    );
  });
});
