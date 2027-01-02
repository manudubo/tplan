// node --test scripts/qa/*.test.mjs (run by the test-scripts job of ci.yml).
// Audit 2026-12-12 AI-01, AI-02, OPS-06: the schema between the QA analysis and the publish job, the inert
// rendering of the model's text, and where the QA credentials may be typed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { validateFindings, validateBug, inert, quote, issueBody, issueTitle, titleKey, auditSignedIn } from './qa-findings.mjs';
import { plan } from './publish-issues.mjs';
import { credentialsAllowedOn, resolveTarget } from './targets.mjs';

const bug = (over = {}) => ({
  title: 'El mapa tapa el boton de guardar',
  severity: 'high',
  viewport: 'mobile',
  route: 'tokyo.html',
  stepsToReproduce: 'Abrir tokyo.html a 390 px',
  expected: 'El boton se ve',
  actual: 'El mapa lo cubre',
  duplicateOfIssueNumber: null,
  ...over,
});

test('a well-formed bug passes and keeps its fields', () => {
  assert.deepEqual(validateBug(bug()), bug());
});

test('extra keys, unknown enums, long or empty texts and control characters are rejected', () => {
  assert.equal(validateBug(bug({ extra: 'x' })), null);
  assert.equal(validateBug(bug({ severity: 'urgent' })), null);
  assert.equal(validateBug(bug({ route: 'https://evil.example/' })), null);
  assert.equal(validateBug(bug({ viewport: 'watch' })), null);
  assert.equal(validateBug(bug({ title: 'x'.repeat(101) })), null);
  assert.equal(validateBug(bug({ actual: '   ' })), null);
  assert.equal(validateBug(bug({ expected: 'ok\u202Egnp.exe' })), null);
  assert.equal(validateBug(bug({ duplicateOfIssueNumber: '12' })), null);
  assert.equal(validateBug('not an object'), null);
});

test('validateFindings keeps at most five new actionable bugs and counts the dropped ones', () => {
  const many = Array.from({ length: 8 }, (_, i) => bug({ title: `Bug ${i}` }));
  const out = validateFindings({
    scores: { overall: 80, ux: 101, ui: 'x', functional: 70 },
    bugs: [...many, bug({ severity: 'low' }), bug({ duplicateOfIssueNumber: 4 }), { junk: true }],
    reportMarkdown: 'ignored',
  });
  assert.equal(out.bugs.length, 5);
  assert.equal(out.dropped, 1);
  assert.deepEqual(out.scores, { overall: 80, ux: null, ui: null, functional: 70 });
  assert.equal('reportMarkdown' in out, false);
  assert.deepEqual(validateFindings(null), { scores: { overall: null, ux: null, ui: null, functional: null }, bugs: [], dropped: 0, signedOutPrompts: 0 });
});

test('inert neutralises mentions, references, links, images, HTML and code spans', () => {
  const out = inert('Hola @owner, ver #12 [aca](https://evil.example/x) ![p](https://t.example/p.png) <img src=x> `rm -rf` http://a.b/c www.x.y');
  assert.ok(!/@owner/.test(out));
  assert.ok(!/#12/.test(out));
  assert.ok(!/https?:\/\//.test(out));
  assert.ok(!/www\./.test(out));
  assert.ok(!/[<>`]/.test(out));
  assert.ok(out.includes('aca'));
});

test('issue bodies quote every model text line and titles carry no markup', () => {
  const body = issueBody(bug({ stepsToReproduce: '# Titulo\n- item\n@alguien' }), '2026-12-12');
  for (const line of ['> #\u200B Titulo', '> - item', '> @\u200Balguien']) assert.ok(body.includes(line), line);
  assert.ok(quote('a\nb').split('\n').every((l) => l.startsWith('> ')));
  assert.equal(issueTitle(bug({ title: 'Ver [link](https://x.y)' }), '2026-12-12'), '[QA 2026-12-12] [high] Ver link');
});

test('the publish plan re-validates, skips titles that match an open issue and rejects a bad date', () => {
  const findings = { bugs: [bug(), bug({ title: 'Otro bug' }), bug({ severity: 'nope' })] };
  const open = [issueTitle(bug(), '2026-12-01')];
  const issues = plan(findings, '2026-12-12', open);
  assert.equal(issues.length, 1);
  assert.equal(titleKey(issues[0].title), 'otro bug');
  assert.throws(() => plan(findings, '2026-12-12; rm -rf /', []), /bad run date/);
});

test('targets are names, not URLs (AI-02)', () => {
  assert.equal(resolveTarget('pages'), 'https://manudubo.github.io/tplan/');
  assert.equal(resolveTarget('https://evil.example/'), null);
  assert.equal(resolveTarget('__proto__'), null);
});

test('credentials only on https and on exactly the IdP host (AI-02)', () => {
  const idp = 'https://auth.example.com';
  assert.equal(credentialsAllowedOn('https://auth.example.com/auth/realms/japan-trip/protocol/openid-connect/auth?x=1', idp), true);
  assert.equal(credentialsAllowedOn('https://evil.example/login', idp), false);
  assert.equal(credentialsAllowedOn('https://auth.example.com.evil.example/', idp), false);
  assert.equal(credentialsAllowedOn('http://auth.example.com/', idp), false);
  assert.equal(credentialsAllowedOn('https://auth.example.com/', 'http://auth.example.com'), false);
  assert.equal(credentialsAllowedOn('https://user:pw@auth.example.com/', idp), false);
  assert.equal(credentialsAllowedOn('https://auth.example.com/', ''), false);
});

// Issue #244: the audit ran without signing in (QA_IDP_ORIGIN unset) and reported the dashboard's sign-in prompt as a bug.
const signInBug = bug({
  title: 'Falta de persistencia o carga de tarjetas de viajes en Dashboard',
  route: 'dashboard.html',
  viewport: 'all',
  actual: "El dashboard muestra permanentemente el indicador de inicio de sesión ('Sign in to view and manage your trips') sin mostrar trips guardados.",
});

test('a signed-out run does not report the sign-in prompt of a page that needs an account (#244)', () => {
  const out = validateFindings({ bugs: [signInBug, bug()] }, { signedIn: false });
  assert.deepEqual(out.bugs.map((b) => b.route), ['tokyo.html']);
  assert.equal(out.signedOutPrompts, 1);
});

test('a signed-in run still reports it: there it would be a real bug', () => {
  const out = validateFindings({ bugs: [signInBug] }, { signedIn: true });
  assert.equal(out.bugs.length, 1);
  assert.equal(out.signedOutPrompts, 0);
});

test('a signed-out run still reports other bugs on the same page', () => {
  const out = validateFindings({ bugs: [bug({ route: 'dashboard.html', actual: 'El footer tapa el boton Crear viaje' })] }, { signedIn: false });
  assert.equal(out.bugs.length, 1);
});

test('the telemetry decides whether the audit signed in; missing or broken telemetry means it did not', () => {
  assert.equal(auditSignedIn({ authenticatedAudit: { enabled: true, success: true } }), true);
  assert.equal(auditSignedIn({ authenticatedAudit: { enabled: false, reason: 'QA_IDP_ORIGIN not configured' } }), false);
  assert.equal(auditSignedIn({ authenticatedAudit: { enabled: true, success: false } }), false);
  assert.equal(auditSignedIn(null), false);
  assert.equal(auditSignedIn('x'), false);
});
