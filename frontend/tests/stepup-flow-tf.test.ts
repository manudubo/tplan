// @vitest-environment node
// Roadmap 03 (docs/design/roadmap/03-step-up-acr-borrado.md): the LoA browser flow v2 in terraform/keycloak/stepup-flow.tf,
// checked without Terraform (none on this machine; terraform/keycloak/tests/stepup-flow.tftest.hcl checks the plan in CI).
// The same rules as docs/practices/keycloak-theme-flow-versioning.md and the invariants of flows.tf:
// a -v2 clone, gated off by default, the v1 flow untouched, one pointer, and the realm attribute only with the pointer.
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'fs';
import { join, resolve } from 'path';

const TF = join(resolve(__dirname, '../..'), 'terraform/keycloak');
const read = (name: string) => readFileSync(join(TF, name), 'utf8');

interface Block { type: string; name: string; body: string }

function resources(hcl: string): Block[] {
  return [...hcl.matchAll(/^resource "([^"]+)" "([^"]+)" \{\n([\s\S]*?)^\}/gm)].map((m) => ({ type: m[1]!, name: m[2]!, body: m[3]! }));
}

function attr(body: string, key: string): string | undefined {
  const m = body.match(new RegExp(`^\\s*${key}\\s*=\\s*("([^"]*)"|[^\\s#]+)`, 'm'));
  return m ? (m[2] ?? m[1]) : undefined;
}

const v2 = resources(read('stepup-flow.tf'));
const v1 = resources(read('flows.tf'));

/** Children of a v2 flow alias: [authenticator or subflow alias, requirement, priority]. */
function children(parentResource: string): Array<{ name: string; id: string; requirement: string; priority: number }> {
  return v2
    .filter((b) => (attr(b.body, 'parent_flow_alias') ?? '').includes(`.${parentResource}[0].alias`))
    .map((b) => ({
      name: b.name,
      id: attr(b.body, 'authenticator') ?? attr(b.body, 'alias')!,
      requirement: attr(b.body, 'requirement')!,
      priority: Number(attr(b.body, 'priority')),
    }))
    .sort((a, b) => a.priority - b.priority);
}

function configOf(executionResource: string): Record<string, string> {
  const cfg = v2.find((b) => b.type === 'keycloak_authentication_execution_config' && b.body.includes(`keycloak_authentication_execution.${executionResource}[0].id`));
  expect(cfg, `config of ${executionResource}`).toBeDefined();
  const config = cfg!.body.slice(cfg!.body.indexOf('config = {'));
  return Object.fromEntries([...config.matchAll(/^\s+"?([\w.-]+)"?\s+=\s+(?:"([^"]*)"|tostring\(local\.(\w+)\))/gm)].map((m) => [m[1]!, m[2] ?? m[3]!]));
}

describe('browser-passkey-v2: a gated clone', () => {
  it('every object is created only with stepup_flow_enabled (off by default: the plan does not change)', () => {
    expect(v2.length).toBeGreaterThanOrEqual(25);
    for (const b of v2) expect(attr(b.body, 'count'), `${b.type}.${b.name}`).toBe('local.stepup_flow_enabled');
    expect(read('variables.tf')).toMatch(/variable "stepup_flow_enabled" \{[^}]*default\s*=\s*false/);
  });

  it('every alias carries -v2 and none collides with the v1 flows', () => {
    const aliases = v2.map((b) => attr(b.body, 'alias')).filter((a): a is string => a !== undefined);
    for (const a of aliases) expect(a).toMatch(/-v2$/);
    expect(new Set(aliases).size).toBe(aliases.length);
    const v1Aliases = new Set(v1.map((b) => attr(b.body, 'alias')).filter(Boolean));
    for (const a of aliases) expect(v1Aliases.has(a)).toBe(false);
  });

  it('v1 is still there, untouched in shape (the rollback target)', () => {
    const flow = v1.find((b) => b.name === 'browser_passkey')!;
    expect(attr(flow.body, 'alias')).toBe('browser-passkey');
    expect(v1.some((b) => b.body.includes('local.stepup_flow_enabled'))).toBe(false);
    expect(v1.filter((b) => attr(b.body, 'authenticator') === 'conditional-level-of-authentication')).toHaveLength(0);
  });

  it('level 1 is the v1 credential step, branch by branch', () => {
    const v1Credential = v1
      .filter((b) => b.type === 'keycloak_authentication_execution' && attr(b.body, 'parent_flow_alias') !== 'keycloak_authentication_flow.browser_passkey.alias')
      .filter((b) => attr(b.body, 'parent_flow_alias') !== 'keycloak_authentication_subflow.registration_form.alias')
      .map((b) => `${attr(b.body, 'authenticator')}:${attr(b.body, 'requirement')}:${attr(b.body, 'priority')}`)
      .sort();
    const loa2 = new Set(['loa2_condition_v2', 'stepup_webauthn_v2', 'stepup_configured_v2', 'stepup_not_used_v2', 'loa1_condition_v2', 'cookie_v2']);
    const v2Credential = v2
      .filter((b) => b.type === 'keycloak_authentication_execution' && !loa2.has(b.name))
      .map((b) => `${attr(b.body, 'authenticator')}:${attr(b.body, 'requirement')}:${attr(b.body, 'priority')}`)
      .sort();
    // The username form moved one level down (priority 20 under loa1-v2 instead of 10 under passkey-forms).
    expect(v2Credential.map((x) => x.replace('auth-username-form:REQUIRED:20', 'auth-username-form:REQUIRED:10'))).toEqual(v1Credential);
    expect(configOf('passkey_done_condition_v2')).toEqual({ credentials: 'webauthn-passwordless', included: 'true' });
  });

  it('passkey-forms-v2 holds level 1 then level 2, both CONDITIONAL on a Level of Authentication condition', () => {
    expect(children('passkey_forms_v2').map((c) => `${c.id}:${c.requirement}`)).toEqual(['loa1-v2:CONDITIONAL', 'loa2-v2:CONDITIONAL']);
    expect(children('loa1_v2').map((c) => `${c.id}:${c.requirement}`)).toEqual([
      'conditional-level-of-authentication:REQUIRED',
      'auth-username-form:REQUIRED',
      'passkey-or-password-v2:REQUIRED',
    ]);
    expect(children('loa2_v2').map((c) => `${c.id}:${c.requirement}`)).toEqual([
      'conditional-level-of-authentication:REQUIRED',
      'stepup-passkey-v2:CONDITIONAL',
    ]);
    expect(configOf('loa1_condition_v2')).toEqual({ 'loa-condition-level': '1', 'loa-max-age': 'stepup_loa1_max_age' });
    expect(configOf('loa2_condition_v2')).toEqual({ 'loa-condition-level': '2', 'loa-max-age': 'stepup_loa2_max_age' });
    expect(read('stepup-flow.tf')).toMatch(/stepup_loa2_max_age = 0\n/);
  });

  it('level 2: the passkey first, only for an account that has one and has not used it in this sign-in', () => {
    expect(children('stepup_passkey_v2').map((c) => `${c.id}:${c.requirement}`)).toEqual([
      'webauthn-authenticator-passwordless:REQUIRED',
      'conditional-user-configured:REQUIRED',
      'conditional-credential:REQUIRED',
    ]);
    expect(configOf('stepup_not_used_v2')).toEqual({ credentials: 'webauthn-passwordless', included: 'false' });
  });

  it('no level mixes REQUIRED or CONDITIONAL with ALTERNATIVE siblings (invariant 1 of flows.tf)', () => {
    const parents = new Set(v2.map((b) => attr(b.body, 'parent_flow_alias')).filter(Boolean));
    for (const parent of parents) {
      const kids = v2.filter((b) => attr(b.body, 'parent_flow_alias') === parent && !(attr(b.body, 'authenticator') ?? '').startsWith('conditional-'));
      const reqs = new Set(kids.map((b) => attr(b.body, 'requirement')));
      expect(reqs.has('ALTERNATIVE') && (reqs.has('REQUIRED') || reqs.has('CONDITIONAL')), String(parent)).toBe(false);
    }
  });
});

describe('the pointer and the realm attribute', () => {
  const flows = read('flows.tf');
  const main = read('main.tf');
  const stepup = read('stepup-flow.tf');

  it('the realm binding reads one pointer, v1 by default, and v2 needs the clone', () => {
    expect(flows).toMatch(/resource "keycloak_authentication_bindings" "browser_flow" \{\n[^}]*browser_flow\s+= local\.active_browser_flow/);
    expect(stepup).toMatch(/active_browser_flow\s+= var\.browser_flow_version == "(v2)" \? "browser-passkey-v2" : "browser-passkey"/);
    expect(read('variables.tf')).toMatch(/variable "browser_flow_version" \{[^}]*default\s*=\s*"v1"/);
    expect(flows).toContain('condition     = var.browser_flow_version == "v1" || var.stepup_flow_enabled');
  });

  it('acr.loa.map is set only while the pointer is v2, so creating the clone changes nothing live', () => {
    expect(main).toMatch(/local\.browser_flow_v2_live \? \{ "acr\.loa\.map" = jsonencode\(local\.acr_loa_map\) \} : \{\}/);
    expect(stepup).toMatch(/browser_flow_v2_live = var\.browser_flow_version == "(v2)"/);
    expect(stepup).toMatch(/acr_loa_map = \{ password = "1", passkey = "2" \}/);
  });
});

// The owner's runbook (docs/security/stepup-acr-runbook.md) must name real files, switches and commands: a runbook that
// drifted from the scripts is worse than none.
describe('the step-up runbook', () => {
  const ROOT = resolve(__dirname, '../..');
  const runbook = readFileSync(join(ROOT, 'docs/security/stepup-acr-runbook.md'), 'utf8');
  const apply = readFileSync(join(ROOT, 'deploy/selfhost/scripts/keycloak-apply.sh'), 'utf8');
  const flow = readFileSync(join(ROOT, 'scripts/ci/keycloak-flow.sh'), 'utf8');
  const envExample = readFileSync(join(ROOT, 'deploy/selfhost/.env.example'), 'utf8');

  it('every repo path it names exists', () => {
    const paths = [...runbook.matchAll(/`((?:backend|frontend|terraform|deploy|scripts|docs|tests)\/[\w./-]+\.(?:ts|tf|hcl|sh|md|yml))`/g)]
      .map((m) => m[1]!);
    expect(paths.length).toBeGreaterThan(10);
    for (const p of paths) expect(existsSync(join(ROOT, p)), p).toBe(true);
  });
  it('the switches it sets are the ones the scripts and .env.example read', () => {
    for (const v of ['STEPUP_FLOW_ENABLED', 'BROWSER_FLOW_VERSION']) {
      expect(runbook).toContain(`${v}=`);
      expect(apply).toContain(v);
      expect(envExample).toMatch(new RegExp(`^${v}=`, 'm'));
    }
    for (const v of ['STEPUP_REQUIRE_ACR', 'STEPUP_ACR', 'PASSKEYS_FROM_BACKEND', 'PASSKEY_SIGNAL']) {
      expect(runbook).toContain(`${v}=true`);
      expect(envExample).toContain(v);
    }
  });
  it('lab first, with the commands keycloak-flow.sh has; production through keycloak-apply.sh and update.sh', () => {
    for (const c of ['start', 'apply', 'stepup', 'stop']) {
      expect(runbook).toContain(`scripts/ci/keycloak-flow.sh ${c}`);
      expect(flow).toMatch(new RegExp(`^\\s*${c}\\) cmd_${c} ;;`, 'm'));
    }
    expect(runbook.indexOf('## 1. Laboratorio')).toBeLessThan(runbook.indexOf('## 2. Producción'));
    expect(runbook).toContain('./scripts/keycloak-apply.sh --dry-run');
    expect(runbook).toContain('./scripts/update.sh');
    expect(apply).toContain('--dry-run');
  });
});
