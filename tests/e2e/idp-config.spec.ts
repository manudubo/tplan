import { expect, test } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Static checks on the Keycloak Terraform + theme sources (Phase 26: KC-01, SEC-11,
 * SEC-13, SEC-19, SEC-25). No browser or Keycloak needed — these guard the config
 * that idp-flow.spec.ts exercises live, so a regression shows up even in CI runs
 * where Keycloak is not available.
 */

const ROOT = path.resolve(__dirname, '../..');
const TF_DIR = path.join(ROOT, 'terraform/keycloak');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf-8');

interface TfBlock {
  type: string;
  name: string;
  body: string;
}

/** Top-level `resource "TYPE" "NAME" { ... }` blocks (closing brace at column 0). */
function resources(hcl: string): TfBlock[] {
  const re = /^resource "([^"]+)" "([^"]+)" \{\n([\s\S]*?)^\}/gm;
  return [...hcl.matchAll(re)].map((m) => ({ type: m[1], name: m[2], body: m[3] }));
}

function attr(body: string, key: string): string | undefined {
  const m = body.match(new RegExp(`^\\s*${key}\\s*=\\s*("([^"]*)"|[^\\s#]+)`, 'm'));
  return m ? (m[2] ?? m[1]) : undefined;
}

interface FlowNode {
  kind: 'subflow' | 'execution';
  id: string; // alias for subflows, authenticator for executions
  requirement: string;
  parent: string; // parent flow alias
}

/** Resolve flows.tf into a parent-alias → children map. */
function flowTree(hcl: string): { roots: string[]; nodes: FlowNode[] } {
  const blocks = resources(hcl);
  const aliasOf = new Map<string, string>();
  for (const b of blocks) {
    if (b.type === 'keycloak_authentication_flow' || b.type === 'keycloak_authentication_subflow') {
      aliasOf.set(`${b.type}.${b.name}`, attr(b.body, 'alias')!);
    }
  }
  const parentAlias = (body: string) => {
    const ref = attr(body, 'parent_flow_alias')!;
    const key = ref.replace(/\.alias$/, '');
    const alias = aliasOf.get(key);
    if (!alias) throw new Error(`unresolved parent_flow_alias ${ref}`);
    return alias;
  };
  const nodes: FlowNode[] = [];
  for (const b of blocks) {
    if (b.type === 'keycloak_authentication_subflow') {
      nodes.push({ kind: 'subflow', id: attr(b.body, 'alias')!, requirement: attr(b.body, 'requirement')!, parent: parentAlias(b.body) });
    } else if (b.type === 'keycloak_authentication_execution') {
      nodes.push({ kind: 'execution', id: attr(b.body, 'authenticator')!, requirement: attr(b.body, 'requirement')!, parent: parentAlias(b.body) });
    }
  }
  const roots = blocks.filter((b) => b.type === 'keycloak_authentication_flow').map((b) => attr(b.body, 'alias')!);
  return { roots, nodes };
}

const isCondition = (n: FlowNode) => n.kind === 'execution' && n.id.startsWith('conditional-');

// Pure file checks: they run once, in the chromium project (firefox/webkit ignore this
// file in tests/playwright.config.ts) instead of being skipped per browser at runtime.
test.describe('Keycloak config invariants (static)', () => {
  const flows = () => flowTree(fs.readFileSync(path.join(TF_DIR, 'flows.tf'), 'utf-8'));

  test('KC-01: no flow level mixes REQUIRED/CONDITIONAL with ALTERNATIVE', () => {
    const { nodes } = flows();
    const parents = new Set(nodes.map((n) => n.parent));
    for (const parent of parents) {
      const kids = nodes.filter((n) => n.parent === parent && !isCondition(n));
      const hasRequired = kids.some((n) => n.requirement === 'REQUIRED' || n.requirement === 'CONDITIONAL');
      const hasAlternative = kids.some((n) => n.requirement === 'ALTERNATIVE');
      // Keycloak silently drops the ALTERNATIVEs in this case — that is what let a bare
      // username authenticate before Phase 26.
      expect(hasRequired && hasAlternative, `flow "${parent}" mixes REQUIRED and ALTERNATIVE`).toBe(false);
    }
  });

  test('KC-01: username form is always followed by a REQUIRED credential subflow', () => {
    const { nodes } = flows();
    const usernameForms = nodes.filter((n) => n.id === 'auth-username-form');
    expect(usernameForms.length).toBeGreaterThan(0);
    for (const uf of usernameForms) {
      const siblings = nodes.filter((n) => n.parent === uf.parent && n !== uf);
      const credential = siblings.find((n) => n.kind === 'subflow' && n.requirement === 'REQUIRED');
      expect(credential, `"${uf.parent}" has no REQUIRED credential subflow after the username`).toBeTruthy();
      const credentialKids = nodes.filter((n) => n.parent === credential!.id);
      expect(credentialKids.length).toBeGreaterThanOrEqual(2);
      expect(credentialKids.every((n) => n.requirement === 'ALTERNATIVE')).toBe(true);
      // Both credentials are reachable somewhere below the credential step.
      const below = (alias: string): string[] =>
        nodes.filter((n) => n.parent === alias).flatMap((n) => (n.kind === 'subflow' ? below(n.id) : [n.id]));
      expect(below(credential!.id)).toEqual(expect.arrayContaining(['auth-password-form', 'webauthn-authenticator-passwordless']));
    }
  });

  test('KC-01 / REG-03: every REQUIRED credential authenticator sits first in a conditional-user-configured subflow', () => {
    const { nodes } = flows();
    const credentials = nodes.filter(
      (n) => n.parent !== 'registration-passkey-form' && (n.id.startsWith('webauthn-authenticator') || n.id === 'auth-password-form'),
    );
    expect(credentials.map((n) => n.id).sort()).toEqual(['auth-password-form', 'webauthn-authenticator-passwordless']);
    const hcl = fs.readFileSync(path.join(TF_DIR, 'flows.tf'), 'utf-8');
    const priorityOf = (authenticator: string, parent: string) =>
      resources(hcl)
        .filter((b) => b.type === 'keycloak_authentication_execution' && attr(b.body, 'authenticator') === authenticator)
        .map((b) => ({ b, parent: attr(b.body, 'parent_flow_alias')! }))
        .filter(({ parent: p }) => {
          const sub = resources(hcl).find((s) => `keycloak_authentication_subflow.${s.name}.alias` === p);
          return sub && attr(sub.body, 'alias') === parent;
        })
        .map(({ b }) => Number(attr(b.body, 'priority')));
    for (const c of credentials) {
      // Not ALTERNATIVE/REQUIRED directly: an unconfigured REQUIRED authenticator is
      // "SETUP_REQUIRED" (counted as passed).
      expect(c.requirement, `${c.id} must be REQUIRED inside its conditional subflow`).toBe('REQUIRED');
      const parent = nodes.find((n) => n.kind === 'subflow' && n.id === c.parent);
      expect(parent?.requirement, `${c.id} parent "${c.parent}" must be CONDITIONAL`).toBe('CONDITIONAL');
      const conditions = nodes.filter((n) => n.parent === c.parent && n.id === 'conditional-user-configured');
      expect(conditions, `"${c.parent}" needs conditional-user-configured`).toHaveLength(1);
      // Authenticator first, condition second: "Try another way" depends on it.
      const [authPrio] = priorityOf(c.id, c.parent);
      const [condPrio] = priorityOf('conditional-user-configured', c.parent);
      expect(authPrio, `${c.id} must come before the condition in "${c.parent}"`).toBeLessThan(condPrio);
    }
  });

  test('REG-01: registration flow asks for no password, is bound, and new users must enrol a passkey', () => {
    const { nodes } = flows();
    const formKids = nodes.filter((n) => n.parent === 'registration-passkey-form');
    expect(formKids.map((n) => n.id)).toContain('registration-user-creation');
    expect(formKids.map((n) => n.id)).not.toContain('registration-password-action');
    const hcl = fs.readFileSync(path.join(TF_DIR, 'flows.tf'), 'utf-8');
    const bindings = resources(hcl).find((b) => b.type === 'keycloak_authentication_bindings')!;
    expect(attr(bindings.body, 'registration_flow')).toBe('keycloak_authentication_flow.registration_passkey.alias');
    const webauthnRa = resources(hcl).find((b) => b.name === 'webauthn_register_passwordless')!;
    expect(attr(webauthnRa.body, 'default_action')).toBe('true');
    // reCAPTCHA only with both keys; the secret is a sensitive variable without default.
    expect(read('terraform/keycloak/main.tf')).toMatch(/recaptcha_enabled = var\.recaptcha_site_key != "" && var\.recaptcha_secret_key != null/);
  });

  test('MAIL-02: the realm sends its e-mails with the active japan-trip e-mail theme, which ships in the image', () => {
    const tf = read('terraform/keycloak/main.tf');
    const realm = resources(tf).find((b) => b.type === 'keycloak_realm')!;
    // The theme pointer is ONE local (keycloak-theme-flow-versioning.md): resolve a `local.x` reference to its value.
    const resolveLocal = (v: string | undefined): string | undefined => {
      const m = v?.match(/^local\.(\w+)$/);
      return m ? attr(tf, m[1]!) : v;
    };
    const theme = resolveLocal(attr(realm.body, 'email_theme'));
    expect(theme).toMatch(/^japan-trip(-v\d+)?$/);
    expect(resolveLocal(attr(realm.body, 'login_theme'))).toBe(theme);
    expect(fs.existsSync(path.join(ROOT, `keycloak/themes/${theme}/email/html/template.ftl`))).toBe(true);
    // Both images copy the whole themes/ directory, so the email/ folder needs no extra step.
    expect(read('keycloak/Dockerfile')).toMatch(/COPY (--chown=\S+ )?themes\/ \/opt\/keycloak\/themes\//);
    expect(read('deploy/selfhost/keycloak/Dockerfile')).toMatch(/COPY (--chown=\S+ )?keycloak\/themes\/ \/opt\/keycloak\/themes\//);
  });

  test('REG-02: e-mail is verified by the backend code, not by Keycloak link; the access token carries email_verified', () => {
    const main = read('terraform/keycloak/main.tf');
    const realm = resources(main).find((b) => b.type === 'keycloak_realm')!;
    expect(attr(realm.body, 'verify_email')).toBe('false');
    expect(attr(realm.body, 'registration_email_as_username')).toBe('true');
    const verifyEmail = resources(main).find((b) => b.name === 'verify_email')!;
    expect(attr(verifyEmail.body, 'default_action')).toBe('false');
    const mapper = resources(read('terraform/keycloak/mappers.tf')).find((b) => b.name === 'email_verified')!;
    expect(attr(mapper.body, 'claim_name')).toBe('email_verified');
    expect(attr(mapper.body, 'claim_value_type')).toBe('boolean');
    expect(attr(mapper.body, 'add_to_access_token')).toBe('true');
  });

  test('REG-06: travelmap-recovery is the only admin-API client allowed in production, with manage-users only', () => {
    const main = read('terraform/keycloak/main.tf');
    const client = resources(main).find((b) => b.name === 'travelmap_recovery')!;
    expect(attr(client.body, 'client_id')).toBe('travelmap-recovery');
    expect(attr(client.body, 'access_type')).toBe('CONFIDENTIAL');
    expect(attr(client.body, 'standard_flow_enabled')).toBe('false');
    expect(attr(client.body, 'direct_access_grants_enabled')).toBe('false');
    expect(attr(client.body, 'full_scope_allowed')).toBe('false');
    const roles = resources(main).filter(
      (b) => b.type === 'keycloak_openid_client_service_account_role' && b.body.includes('travelmap_recovery'),
    );
    expect(roles.map((r) => attr(r.body, 'role'))).toEqual(['manage-users']);
    expect(resources(main).filter((b) => b.type === 'keycloak_openid_client_service_account_realm_role')).toHaveLength(0);
    expect(main).toMatch(/!local\.production \|\| !local\.create_worker_client/);
    // full_scope_allowed=false: the token carries only roles on the client's Scope tab, so the
    // manage-users role must also be scope-mapped or every Admin API call answers 403.
    const scope = resources(main).find((b) => b.type === 'keycloak_generic_role_mapper' && b.name === 'recovery_scope_manage_users');
    expect(scope, 'scope mapping for travelmap-recovery').toBeTruthy();
    expect(scope!.body).toMatch(/keycloak_openid_client\.travelmap_recovery\[0\]\.id/);
    expect(main).toMatch(/data "keycloak_role" "realm_management_manage_users"[\s\S]*?name\s+= "manage-users"/);
    // The secret is only ever a sensitive output.
    expect(main).toMatch(/output "recovery_client_secret" \{\n\s+value\s+= one\(keycloak_openid_client\.travelmap_recovery\[\*\]\.client_secret\)\n\s+sensitive = true/);
  });

  test('SEC-13: browser flow is bound only by keycloak_authentication_bindings', () => {
    const all = fs.readdirSync(TF_DIR).filter((f) => f.endsWith('.tf')).map((f) => fs.readFileSync(path.join(TF_DIR, f), 'utf-8')).join('\n');
    const realm = resources(all).find((b) => b.type === 'keycloak_realm')!;
    expect(attr(realm.body, 'browser_flow')).toBeUndefined();
    const bindings = resources(all).filter((b) => b.type === 'keycloak_authentication_bindings');
    // japan-trip, plus the opt-in master realm one (MASTER-PASSKEY-01, master-passkeys.tf, count = 0 by default).
    expect(bindings.map((b) => b.name).sort()).toEqual(['browser_flow', 'master_browser_flow']);
    // The ONE pointer (roadmap 03, stepup-flow.tf): v1 by default, the LoA clone v2 only when the owner opts in.
    expect(attr(bindings.find((b) => b.name === 'browser_flow')!.body, 'browser_flow')).toBe('local.active_browser_flow');
    expect(all).toMatch(/active_browser_flow\s*=\s*var\.browser_flow_version == "v2" \? "browser-passkey-v2" : "browser-passkey"/);
    const master = bindings.find((b) => b.name === 'master_browser_flow')!;
    // The ONE pointer (MASTER-MFA-01, master-mfa.tf): v1 by default, v2 only when the owner opts in.
    expect(attr(master.body, 'browser_flow')).toBe('local.master_active_browser_flow');
    expect(all).toMatch(/master_active_browser_flow\s*=\s*var\.master_browser_flow_version == "v2" \? "master-browser-passkey-v2" : "master-browser-passkey"/);
    // Only the browser flow: direct grant (admin-cli password grant of keycloak-apply.sh) stays the server's.
    expect(master.body).not.toMatch(/direct_grant_flow|registration_flow|reset_credentials_flow/);
    // No other artifact may set the realm's flow.
    expect(fs.existsSync(path.join(ROOT, 'keycloak/apply-local-settings.sh'))).toBe(false);
    expect(fs.existsSync(path.join(ROOT, 'keycloak/realm-export.json'))).toBe(false);
  });

  test('SEC-19: password variables have no usable default (absent or null) and are sensitive', () => {
    const vars = resources(read('terraform/keycloak/variables.tf').replace(/^variable /gm, 'resource "variable" '));
    const passwords = vars.filter((v) => v.name.endsWith('_password'));
    expect(passwords.length).toBeGreaterThanOrEqual(7); // six test users + smtp_password
    for (const v of passwords) {
      const def = attr(v.body, 'default');
      expect(def === undefined || def === 'null', `variable ${v.name} must not have a default value`).toBe(true);
      expect(attr(v.body, 'sensitive')).toBe('true');
    }
    // null defaults are only safe because a precondition demands real values when used.
    expect(read('terraform/keycloak/main.tf')).toMatch(/!local\.create_test_users \|\| alltrue\(\[for p in local\.test_passwords : p != null\]\)/);
  });

  test('PROD: production profile guards are preconditions, not comments', () => {
    const main = read('terraform/keycloak/main.tf');
    const realm = resources(main).find((b) => b.type === 'keycloak_realm')!;
    for (const guard of [
      /!local\.production \|\| var\.ssl_required == "all"/,
      /!local\.production \|\| !local\.create_test_users/,
      /!local\.production \|\| var\.webauthn_rp_id != "localhost"/,
      /!local\.production \|\| \(\(startswith\(var\.kc_url, "https:\/\/"\) \|\| local\.kc_url_loopback\) && !var\.kc_tls_insecure_skip_verify\)/,
      /!local\.production \|\| \(var\.smtp_host != "mailpit"/,
    ]) {
      expect(realm.body, String(guard)).toMatch(guard);
    }
    // Plain http only for a loopback admin URL (self-host admin port), never a remote one.
    expect(main).toMatch(/kc_url_loopback = can\(regex\("\^http:\/\/\(127\\\\\.0\\\\\.0\\\\\.1\|localhost\|/);
    // TLS verification of the admin connection is never hard-coded off.
    expect(read('terraform/keycloak/versions.tf')).toMatch(/tls_insecure_skip_verify\s*=\s*var\.kc_tls_insecure_skip_verify/);
  });

  test('PROD: brute-force detection on, temporary lockouts only; both WebAuthn policies use var.webauthn_rp_id', () => {
    const realm = resources(read('terraform/keycloak/main.tf')).find((b) => b.type === 'keycloak_realm')!;
    expect(realm.body).toMatch(/brute_force_detection\s*\{/);
    expect(attr(realm.body, 'permanent_lockout')).toBe('false');
    expect(realm.body.match(/relying_party_id\s*=\s*var\.webauthn_rp_id/g)).toHaveLength(2);
  });

  test('PROD: frontend client has exact redirect URIs (no wildcards) and explicit web origins', () => {
    const main = read('terraform/keycloak/main.tf');
    const client = resources(main).find((b) => b.name === 'japan_trip_frontend')!;
    expect(attr(client.body, 'valid_redirect_uris')).toBe('local.redirect_uris');
    expect(attr(client.body, 'web_origins')).toBe('local.all_origins');
    expect(attr(client.body, 'direct_access_grants_enabled')).toBe('false');
    expect(attr(client.body, 'implicit_flow_enabled')).toBe('false');
    expect(attr(client.body, 'pkce_code_challenge_method')).toBe('S256');
    expect(main).not.toMatch(/web_origins\s*=\s*\[\s*"[+*]"/);
    expect(main).not.toMatch(/"[^"\n]*\*"/); // no wildcard redirect/origin string anywhere
    // Production never lists the Vite dev origins: they enter only through primary_origins, and only when the
    // profile is not production; every origin the client registers is primary_origins plus the exact extra
    // frontends (HOST-FE-01), nothing else.
    expect(main).toMatch(/primary_origins\s*=\s*local\.production \? local\.app_origins : concat\(local\.app_origins, var\.local_dev_origins\)/);
    expect(main).toMatch(/all_origins\s*=\s*distinct\(concat\(local\.primary_origins, \[for e in local\.extra_apps : e\.origin\]\)\)/);
    const devUses = (main.match(/var\.local_dev_origins/g) ?? []).length;
    expect(devUses, 'var.local_dev_origins may only feed primary_origins and the non-production app_home_url').toBe(2);
  });

  test('PROD: Playwright test users and the manage-users worker client are conditional', () => {
    const main = read('terraform/keycloak/main.tf');
    const all = resources(main).filter((r) => r.type === 'keycloak_user');
    // The owner's own console account is the one user that exists in production: it is created only
    // when its credentials are supplied (never a default), in the MASTER realm (the only console that
    // administers every realm) with the realm role "admin", and its grant is under the same switch.
    const owner = all.find((r) => r.name === 'owner_admin')!;
    expect(owner.body).toMatch(/count\s*=\s*local\.owner_admin_enabled \? 1 : 0/);
    expect(owner.body).toMatch(/realm_id\s*=\s*data\.keycloak_realm\.master\[0\]\.id/);
    expect(owner.body).toMatch(/temporary\s*=\s*false/);
    expect(main).toMatch(/owner_admin_enabled\s*=\s*nonsensitive\(var\.owner_admin_password != null\) && var\.owner_admin_username != null/);
    expect(main).toMatch(/data "keycloak_realm" "master" \{[^}]*realm\s*=\s*"master"/);
    expect(main).toMatch(/data "keycloak_role" "master_admin" \{[^}]*name\s*=\s*"admin"/);
    const grant = resources(main).find((r) => r.name === 'owner_admin_roles')!;
    expect(grant.body).toMatch(/count\s*=\s*local\.owner_admin_enabled \? 1 : 0/);
    expect(grant.body).toMatch(/exhaustive\s*=\s*false/);
    const vars = read('terraform/keycloak/variables.tf');
    expect(vars).toMatch(/variable "owner_admin_password" \{[^}]*sensitive\s*=\s*true[^}]*default\s*=\s*null/);
    expect(vars).toMatch(/variable "owner_admin_username" \{[^}]*default\s*=\s*null/);
    expect(main).not.toMatch(/var\.admin_(username|password)/); // the old realm-level variables are gone
    const users = all.filter((r) => r.name !== 'owner_admin');
    expect(users.length).toBe(6);
    for (const b of users) {
      expect(b.body, `keycloak_user.${b.name}`).toMatch(/count = local\.create_test_users \? 1 : 0/);
    }
    const worker = resources(main).find((b) => b.name === 'japan_trip_worker')!;
    expect(worker.body).toMatch(/count = local\.create_worker_client \? 1 : 0/);
  });

  test('PASSKEY-REGISTER: the enrol button starts disabled and the module enables it once its click handler exists', () => {
    // A click before the deferred module ran was lost silently (no handler, button outside the form).
    const ftl = read('keycloak/themes/japan-trip/login/webauthn-register.ftl');
    expect(ftl).toMatch(/<input type="submit"[^>]*id="registerWebAuthn"[^>]*\sdisabled\/>/);
    expect(ftl.indexOf('registerButton.addEventListener')).toBeGreaterThan(-1);
    expect(ftl.indexOf('registerButton.disabled = false')).toBeGreaterThan(ftl.indexOf('registerButton.addEventListener'));
  });

  test('SEC-25: user-editable attributes stay out of the access token and out of token introspection', () => {
    const mappers = resources(read('terraform/keycloak/mappers.tf'));
    for (const name of ['avatar_url', 'preferences']) {
      const m = mappers.find((b) => b.name === name);
      expect(m, `mapper ${name}`).toBeTruthy();
      expect(attr(m!.body, 'add_to_access_token')).toBe('false');
      // provider >= 5.8 defaults this to true
      expect(attr(m!.body, 'add_to_token_introspection')).toBe('false');
    }
  });

  test('PASSKEY-FIRST: passkeys are on for the realm, with resident keys and required user verification', () => {
    const main = read('terraform/keycloak/main.tf');
    const realm = resources(main).find((b) => b.type === 'keycloak_realm')!;
    const policy = realm.body.match(/web_authn_passwordless_policy\s*\{([\s\S]*?)\n  \}/)![1]!;
    expect(attr(policy, 'passwordless_passkeys_enabled')).toBe('true');
    // A passkey signs the user in with no username and no second factor: both must hold on the
    // device (the passkey is a discoverable credential, the user is verified by biometrics or PIN).
    // One attribute is sent, never both: require_resident_key = "Yes" by default, and
    // discoverable_credential = "required" behind webauthn_discoverable_credential (Keycloak >= 26.7).
    expect(policy).toMatch(/^\s*require_resident_key\s*=\s*var\.webauthn_discoverable_credential \? null : "Yes"\s*$/m);
    expect(policy).toMatch(/^\s*discoverable_credential\s*=\s*var\.webauthn_discoverable_credential \? "required" : null\s*$/m);
    expect(read('terraform/keycloak/variables.tf')).toMatch(/variable "webauthn_discoverable_credential" \{[^}]*default\s*=\s*false/);
    expect(attr(policy, 'user_verification_requirement')).toBe('required');
    // The switch needs provider 5.8.0 or later (versions.tf and the lock file agree).
    expect(read('terraform/keycloak/versions.tf')).toMatch(/version = ">= 5\.(8|9|1\d)\.\d+"/);
    const lock = read('terraform/keycloak/.terraform.lock.hcl');
    const locked = lock.match(/provider "registry\.terraform\.io\/keycloak\/keycloak" \{\s+version\s+= "(\d+)\.(\d+)\.\d+"/)!;
    expect(Number(locked[1]) * 100 + Number(locked[2])).toBeGreaterThanOrEqual(508);
  });

  test('PASSKEY-FIRST: the credential step stays REQUIRED; "passkey already used" is one more ALTERNATIVE branch', () => {
    const hcl = read('terraform/keycloak/flows.tf');
    const { nodes } = flowTree(hcl);
    // Never CONDITIONAL: Keycloak skips a CONDITIONAL subflow that has no condition yet, so an
    // upgrade (or a typo) would let a bare username through (reproduced on Keycloak 26.6.1).
    expect(nodes.find((n) => n.kind === 'subflow' && n.id === 'passkey-or-password')?.requirement).toBe('REQUIRED');
    const branches = nodes.filter((n) => n.parent === 'passkey-or-password');
    expect(branches.map((n) => [n.id, n.requirement]).sort()).toEqual([
      ['passkey', 'ALTERNATIVE'],
      ['passkey-done', 'ALTERNATIVE'],
      ['password', 'ALTERNATIVE'],
    ]);
    const gate = nodes.filter((n) => n.parent === 'passkey-done');
    expect(gate.map((n) => [n.id, n.requirement])).toEqual([['passkey-done-if-used', 'CONDITIONAL']]);
    const inner = nodes.filter((n) => n.parent === 'passkey-done-if-used');
    expect(inner.map((n) => n.id).sort()).toEqual(['allow-access-authenticator', 'conditional-credential']);
    expect(inner.every((n) => n.requirement === 'REQUIRED')).toBe(true);
  });

  test('PASSKEY-FIRST: allow-access is only ever the body of the passkey-used condition, and the condition is the right one', () => {
    const hcl = read('terraform/keycloak/flows.tf');
    const blocks = resources(hcl);
    const allow = blocks.filter((b) => attr(b.body, 'authenticator') === 'allow-access-authenticator');
    expect(allow, 'allow-access-authenticator appears once in the realm flows').toHaveLength(1);
    expect(attr(allow[0]!.body, 'parent_flow_alias')).toBe('keycloak_authentication_subflow.passkey_done_if_used.alias');
    // The condition is "a passkey was used in this session", nothing weaker. conditional-credential
    // reads the credentials Keycloak has actually validated (webauthn-passwordless, with user verification).
    const condition = blocks.find((b) => b.type === 'keycloak_authentication_execution' && b.name === 'passkey_done_condition')!;
    expect(attr(condition.body, 'authenticator')).toBe('conditional-credential');
    const config = blocks.find((b) => b.type === 'keycloak_authentication_execution_config' && b.name === 'passkey_done_condition')!;
    expect(config.body).toMatch(/credentials\s+= "webauthn-passwordless"/);
    expect(config.body).toMatch(/included\s+= "true"/);
    expect(config.body).not.toMatch(/"password"|"otp"|"none"/);
    // Condition first, allow-access second: otherwise Keycloak's selection resolver swaps
    // allow-access for the WebAuthn authenticator and asks for the passkey a second time.
    expect(Number(attr(condition.body, 'priority'))).toBeLessThan(Number(attr(allow[0]!.body, 'priority')));
    // The branch sits before the real credential branches, and the bindings wait for it.
    const priority = (name: string) => Number(attr(blocks.find((b) => b.name === name)!.body, 'priority'));
    expect(priority('passkey_done')).toBeLessThan(priority('passkey'));
    const bindings = blocks.find((b) => b.type === 'keycloak_authentication_bindings')!;
    expect(bindings.body).toContain('keycloak_authentication_execution_config.passkey_done_condition');
  });

  test('SEC-11: every ?no_esc in the theme goes through kcSanitize() or is the JS-string whitelist entry (full whitelist: idp-theme-escape-static)', () => {
    const themeDir = path.join(ROOT, 'keycloak/themes');
    const ftl: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith('.ftl')) ftl.push(p);
      }
    };
    walk(themeDir);
    expect(ftl.length).toBeGreaterThan(0);
    for (const file of ftl) {
      for (const m of fs.readFileSync(file, 'utf-8').matchAll(/\$\{([^}]*)\?no_esc\}/g)) {
        expect(m[1].trim(), `${path.relative(ROOT, file)}: ${m[0]}`).toMatch(/^(kcSanitize\(|url\.ssoLoginInOtherTabsUrl\?js_string$)/);
      }
    }
  });
});
