import { test } from 'node:test';
import assert from 'node:assert/strict';
import { artifactNavigationTarget, isArtifactPath, rewriteArtifactLinks } from '../public/artifact-links.js';

const ORIGIN = 'https://artifacts.craftdesign.group';

test('artifactNavigationTarget accepts only same-origin /v/ and /c/ artifact paths', () => {
  assert.equal(isArtifactPath('/v/abc123_XYZ-9'), true);
  assert.equal(isArtifactPath('/c/my-slug'), true);
  assert.equal(isArtifactPath('/v/nested/path'), false);
  assert.equal(isArtifactPath('/login'), false);

  assert.equal(
    artifactNavigationTarget(`${ORIGIN}/v/abc123#${'a'.repeat(64)}`, ORIGIN),
    `${ORIGIN}/v/abc123#${'a'.repeat(64)}`,
  );
  assert.equal(
    artifactNavigationTarget(`/v/other-doc?thread=${'b'.repeat(40)}#@${'c'.repeat(16)}`, ORIGIN),
    `${ORIGIN}/v/other-doc?thread=${'b'.repeat(40)}#@${'c'.repeat(16)}`,
  );
  assert.equal(
    artifactNavigationTarget(`/c/clean-doc#${'d'.repeat(64)}`, ORIGIN),
    `${ORIGIN}/c/clean-doc#${'d'.repeat(64)}`,
  );

  for (const rejected of [
    '',
    'javascript:alert(1)',
    'data:text/html,<h1>x</h1>',
    'https://evil.example/v/abc123',
    `${ORIGIN}/`,
    `${ORIGIN}/login`,
    `${ORIGIN}/api/auth/logout`,
    `${ORIGIN}/api/artifacts/abc123`,
    `${ORIGIN}/v/../login`,
    `${ORIGIN}/v/abc/extra`,
    `${ORIGIN}/v/${'a'.repeat(65)}`,
    `${ORIGIN}/v/abc123#${'x'.repeat(2100)}`,
    '//evil.example/v/abc123',
  ]) {
    assert.equal(artifactNavigationTarget(rejected, ORIGIN), null, `must reject: ${rejected}`);
  }
});

test('rewriteArtifactLinks normalizes root-relative artifact hrefs and opens off-origin links in new tabs', () => {
  function fakeLink(attrs) {
    const map = new Map(Object.entries(attrs));
    return {
      getAttribute: k => (map.has(k) ? map.get(k) : null),
      setAttribute: (k, v) => map.set(k, String(v)),
      attrs: () => Object.fromEntries(map),
    };
  }
  const links = [
    fakeLink({ href: `/v/other-doc#${'a'.repeat(64)}` }),
    fakeLink({ href: `/c/clean-doc#${'b'.repeat(64)}`, target: '_blank' }),
    fakeLink({ href: `${ORIGIN}/v/abs-doc` }),
    fakeLink({ href: `${ORIGIN}/v/abs-blank`, target: '_blank' }),
    fakeLink({ href: 'https://pub.artifacts.craftdesign.group/abc123456789/' }),
    fakeLink({ href: 'https://other-instance.example/v/xyz#tok' }),
    fakeLink({ href: `${ORIGIN}/?view=all` }),
    fakeLink({ href: '#section-2' }),
    fakeLink({ href: 'page2.html' }),
    fakeLink({ href: 'mailto:dan@example.com' }),
  ];
  const doc = { querySelectorAll: () => links };
  rewriteArtifactLinks(doc, ORIGIN);

  assert.deepEqual(links[0].attrs(), { href: `${ORIGIN}/v/other-doc#${'a'.repeat(64)}` });
  assert.deepEqual(links[1].attrs(), { href: `${ORIGIN}/c/clean-doc#${'b'.repeat(64)}`, target: '_blank', rel: 'noopener noreferrer' });
  assert.deepEqual(links[2].attrs(), { href: `${ORIGIN}/v/abs-doc` });
  assert.deepEqual(links[3].attrs(), { href: `${ORIGIN}/v/abs-blank`, target: '_blank', rel: 'noopener noreferrer' });
  assert.deepEqual(links[4].attrs(), { href: 'https://pub.artifacts.craftdesign.group/abc123456789/', target: '_blank', rel: 'noopener noreferrer' });
  assert.deepEqual(links[5].attrs(), { href: 'https://other-instance.example/v/xyz#tok', target: '_blank', rel: 'noopener noreferrer' });
  assert.deepEqual(links[6].attrs(), { href: `${ORIGIN}/?view=all`, target: '_blank', rel: 'noopener noreferrer' });
  assert.deepEqual(links[7].attrs(), { href: '#section-2' });
  assert.deepEqual(links[8].attrs(), { href: 'page2.html' });
  assert.deepEqual(links[9].attrs(), { href: 'mailto:dan@example.com' });
});
