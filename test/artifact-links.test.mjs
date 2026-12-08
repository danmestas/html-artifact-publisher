import { test } from 'node:test';
import assert from 'node:assert/strict';
import { artifactNavigationTarget, defaultArtifactPage, isArtifactPath, resolveRepoHtmlLink, rewriteArtifactLinks, selectArtifactPage } from '../public/artifact-links.js';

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

test('resolveRepoHtmlLink resolves relative HTML links against the current page and rejects non-HTML or external hrefs', () => {
  assert.deepEqual(resolveRepoHtmlLink('features/b.html', 'index.html'), { path: 'features/b.html', hash: '' });
  assert.deepEqual(resolveRepoHtmlLink('features/b.html#section-2', 'index.html'), { path: 'features/b.html', hash: '#section-2' });
  assert.deepEqual(resolveRepoHtmlLink('c.htm?x=1#top', 'features/b.html'), { path: 'features/c.htm', hash: '#top' });
  assert.deepEqual(resolveRepoHtmlLink('../index.html', 'features/b.html'), { path: 'index.html', hash: '' });
  assert.deepEqual(resolveRepoHtmlLink('./sibling.html', 'features/b.html'), { path: 'features/sibling.html', hash: '' });
  assert.deepEqual(resolveRepoHtmlLink('my%20page.html#a', 'index.html'), { path: 'my page.html', hash: '#a' });

  for (const rejected of [
    '',
    '#section-2',
    '/v/other',
    '/features/b.html',
    'https://example.com/b.html',
    '//example.com/b.html',
    'mailto:dan@example.com',
    'javascript:alert(1)',
    'kit/a.css',
    'diagram.svg',
    'data.json',
  ]) {
    assert.equal(resolveRepoHtmlLink(rejected, 'features/b.html'), null, `must reject: ${rejected}`);
  }
});

test('selectArtifactPage honours a valid HTML page and falls back to the default entry', () => {
  const files = { 'kit/a.css': '', 'features/b.html': '', 'index.html': '' };
  assert.equal(defaultArtifactPage(files), 'index.html');
  assert.equal(selectArtifactPage(files, 'features/b.html'), 'features/b.html');
  assert.equal(selectArtifactPage(files, 'missing.html'), 'index.html');
  assert.equal(selectArtifactPage(files, 'kit/a.css'), 'index.html');
  assert.equal(selectArtifactPage(files, 'toString'), 'index.html');
  assert.equal(selectArtifactPage(files, ''), 'index.html');
  assert.equal(defaultArtifactPage({ 'kit/a.css': '', 'book.htm': '' }), 'book.htm');
});
