// @vitest-environment node
// Audit 2026-12-12 AI-01, AI-02, AI-03, OPS-06: the QA workflow that feeds the live site to an LLM is split in
// two. The job that reads untrusted content (the site, the model's answer) has no write permission, no write
// token and only the secrets its scripts need; the job that writes issues holds no secret, installs nothing and
// reads only the validated findings artifact. Parses the real YAML.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { parse } from 'yaml';

interface Step {
  name?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
}
interface Job {
  needs?: string | string[];
  'runs-on'?: string;
  permissions?: Record<string, string>;
  env?: Record<string, string>;
  steps: Step[];
}
interface Workflow {
  on: { workflow_dispatch?: { inputs?: Record<string, { type?: string; options?: string[] }> } } & Record<string, unknown>;
  permissions?: Record<string, string>;
  jobs: Record<string, Job>;
}

const FILE = resolve(__dirname, '../../.github/workflows/qa-continuous-audit.yml');
const raw = readFileSync(FILE, 'utf8');
const wf = parse(raw) as Workflow;
const analyze = wf.jobs['analyze']!;
const publish = wf.jobs['publish']!;
const text = (j: Job) => JSON.stringify(j);
const secretsIn = (j: Job) => [...new Set([...text(j).matchAll(/secrets\.([A-Z0-9_]+)/g)].map((m) => m[1]!))].sort();
const writes = (p: Record<string, string> | undefined) => Object.entries(p ?? {}).filter(([, v]) => v !== 'read' && v !== 'none');

describe('QA audit workflow: analysis and publication are separate jobs (AI-01, OPS-06)', () => {
  it('has exactly the analyze and publish jobs, publish after analyze', () => {
    expect(Object.keys(wf.jobs).sort()).toEqual(['analyze', 'publish']);
    expect([publish.needs].flat()).toEqual(['analyze']);
  });

  it('grants nothing at workflow level', () => {
    expect(wf.permissions).toEqual({});
  });

  it('the job that reads the site and runs the LLM has no write permission', () => {
    expect(analyze.permissions).toBeDefined();
    expect(writes(analyze.permissions)).toEqual([]);
  });

  it('the LLM job holds only the secrets its scripts need, each in the step that uses it', () => {
    expect(secretsIn(analyze)).toEqual(['GEMINI_API_KEY', 'QA_PASSWORD', 'QA_USERNAME']);
    expect(analyze.env).toBeUndefined();
    const llm = analyze.steps.find((s) => (s.run ?? '').includes('gemini-analyze.mjs'))!;
    expect(Object.keys(llm.env ?? {}).filter((k) => /TOKEN|PASSWORD|USERNAME/.test(k))).toEqual([]);
    const crawl = analyze.steps.find((s) => (s.run ?? '').includes('e2e-audit.mjs'))!;
    expect(JSON.stringify(crawl.env)).not.toContain('GEMINI');
  });

  it('the only token in the LLM job is the read-only one, in the issue listing step', () => {
    const withToken = analyze.steps.filter((s) => JSON.stringify(s).includes('github.token'));
    expect(withToken).toHaveLength(1);
    expect(withToken[0]!.run).toMatch(/^mkdir -p "\$OUT"\ngh issue list /);
    expect(withToken[0]!.run).not.toMatch(/gh issue (create|edit|comment)|gh pr|gh api/);
  });

  it('the publishing job holds no secret, writes only issues and installs nothing', () => {
    expect(secretsIn(publish)).toEqual([]);
    expect(publish.permissions).toEqual({ contents: 'read', issues: 'write' });
    for (const s of publish.steps) {
      expect(s.run ?? '', s.name).not.toMatch(/\bnpm\b|\bnpx\b|playwright|curl|bash /);
      if (s.run) expect(s.run).toMatch(/^node scripts\/qa\/publish-issues\.mjs /);
    }
  });

  it('the publishing job reads only the validated findings artifact', () => {
    const dl = publish.steps.filter((s) => s.uses?.startsWith('actions/download-artifact@'));
    expect(dl).toHaveLength(1);
    expect(dl[0]!.with?.['name']).toBe('qa-findings');
    const up = analyze.steps.filter((s) => s.uses?.startsWith('actions/upload-artifact@'));
    expect(up).toHaveLength(1);
    expect(up[0]!.with?.['name']).toBe('qa-findings');
    expect(up[0]!.with?.['path']).toBe('qa-findings.json');
    expect(Number(up[0]!.with?.['retention-days'])).toBeLessThanOrEqual(3);
    // The file is produced by the schema validation, after the model ran.
    const validate = analyze.steps.findIndex((s) => (s.run ?? '').startsWith('node scripts/qa/qa-findings.mjs '));
    const llm = analyze.steps.findIndex((s) => (s.run ?? '').includes('gemini-analyze.mjs'));
    expect(validate).toBeGreaterThan(llm);
    expect(analyze.steps.indexOf(up[0]!)).toBeGreaterThan(validate);
  });

  it('no job persists a token in .git, commits, pushes or opens a pull request', () => {
    for (const job of [analyze, publish]) {
      for (const s of job.steps.filter((x) => x.uses?.startsWith('actions/checkout@'))) expect(s.with?.['persist-credentials']).toBe(false);
    }
    expect(raw).not.toMatch(/git push|git commit|gh pr create|contents: write|pull-requests: write/);
  });

  it('the model report is written to the run scratch directory, never to docs/qa-reports (no reinjection)', () => {
    const llm = analyze.steps.find((s) => (s.run ?? '').includes('gemini-analyze.mjs'))!;
    expect(llm.env?.['QA_REPORTS_DIR']).toMatch(/^qa-artifacts\//);
  });
});

describe('QA audit workflow: no free target, credentials only on the IdP host (AI-02)', () => {
  it('manual runs take a named target from a fixed list, never a URL', () => {
    const inputs = wf.on.workflow_dispatch?.inputs ?? {};
    expect(Object.keys(inputs).length).toBeGreaterThan(0);
    for (const [name, input] of Object.entries(inputs)) {
      expect(input.type, name).toBe('choice');
      for (const o of input.options ?? []) expect(o).not.toMatch(/[:/]/);
    }
    expect(raw).not.toContain('inputs.base_url');
  });

  it('the base URL comes from scripts/qa/targets.mjs and the IdP origin from a repository variable', () => {
    const crawl = analyze.steps.find((s) => (s.run ?? '').includes('e2e-audit.mjs'))!;
    expect(crawl.env?.['QA_BASE_URL']).toBe('${{ steps.meta.outputs.base_url }}');
    expect(crawl.env?.['QA_IDP_ORIGIN']).toBe('${{ vars.QA_IDP_ORIGIN }}');
    const meta = analyze.steps.find((s) => (s as { id?: string }).id === 'meta')!;
    expect(meta.run).toContain('node scripts/qa/targets.mjs "$TARGET"');
    const audit = readFileSync(resolve(__dirname, '../../scripts/qa/e2e-audit.mjs'), 'utf8');
    // The realm asks in two steps (#208: username, then password): each field is typed only after its page's host was
    // checked against the IdP origin, inside signInIdentityFirst, and the audit signs in only through it.
    const fn = audit.slice(audit.indexOf('export async function signInIdentityFirst'));
    const body = fn.slice(0, fn.indexOf('\n}\n'));
    expect(body).toContain('credentialsAllowedOn(page.url(), idpOrigin)');
    const userFill = body.indexOf('userField.fill(username)');
    const passFill = body.indexOf('passwordField.fill(password)');
    expect(userFill).toBeGreaterThan(-1);
    expect(passFill).toBeGreaterThan(userFill);
    expect(body.lastIndexOf("refuseOffIdp('Username')", userFill)).toBeGreaterThan(-1);
    const passCheck = body.lastIndexOf("refuseOffIdp('Password')", passFill);
    expect(passCheck).toBeGreaterThan(userFill);
    expect(audit).toContain('signInIdentityFirst(page, QA_USERNAME, QA_PASSWORD');
    expect(audit, 'no other place types into the sign-in form').not.toMatch(/page\.fill\('#(username|password)/);
  });
});

describe('QA audit workflow: what leaves the run (AI-03)', () => {
  it('uploads no screenshots or telemetry', () => {
    expect(raw).not.toMatch(/path: qa-artifacts\//);
    expect(raw).not.toMatch(/retention-days: (?:[4-9]|\d{2,})\b/);
  });

  it('the scripts run in CI with node --test', () => {
    const ci = parse(readFileSync(resolve(__dirname, '../../.github/workflows/ci.yml'), 'utf8')) as Workflow;
    expect(ci.jobs['test-scripts']!.steps.some((s) => s.run === 'node --test scripts/qa/*.test.mjs')).toBe(true);
  });
});
