import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  resolveSafeUrl,
  repoRawBaseFor,
} from '../src/components/safe-markdown-core.ts';

const base = repoRawBaseFor('org/model', 'abc');
assert.ok(base.startsWith('https://huggingface.co/org/model/raw/abc/'));

test('resolveSafeUrl pins relative links/images to the repo raw base', () => {
  assert.equal(
    resolveSafeUrl('/images/cat.png', 'image', base),
    'https://huggingface.co/org/model/raw/abc/images/cat.png',
  );
  assert.equal(
    resolveSafeUrl('images/cat.png', 'image', base),
    'https://huggingface.co/org/model/raw/abc/images/cat.png',
  );
  // `..` from the raw base climbs back into raw/, never escaping the repo.
  assert.equal(
    resolveSafeUrl('../other.md', 'link', base),
    'https://huggingface.co/org/model/raw/other.md',
  );
  assert.equal(
    resolveSafeUrl('/README.md', 'link', base),
    'https://huggingface.co/org/model/raw/abc/README.md',
  );
});

test('resolveSafeUrl passes through absolute http(s) and mailto, preserves in-page anchors', () => {
  assert.equal(
    resolveSafeUrl('https://huggingface.co/x', 'link', base),
    'https://huggingface.co/x',
  );
  assert.equal(
    resolveSafeUrl('http://example.com/a.png', 'image', base),
    'http://example.com/a.png',
  );
  assert.equal(resolveSafeUrl('mailto:a@b.co', 'link', base), 'mailto:a@b.co');
  assert.equal(resolveSafeUrl('mailto:a@b.co', 'image', base), null);
  assert.equal(resolveSafeUrl('#section', 'link', base), '#section');
  assert.equal(resolveSafeUrl('#section-two', 'link', base), '#section-two');
});

test('resolveSafeUrl blocks javascript:, data:, and file: schemes', () => {
  assert.equal(resolveSafeUrl('javascript:alert(1)', 'link', base), null);
  assert.equal(resolveSafeUrl('javascript:void(0)', 'link', base), null);
  assert.equal(resolveSafeUrl('data:text/html,x', 'image', base), null);
  assert.equal(resolveSafeUrl('data:image/png;base64,x', 'image', base), null);
  assert.equal(resolveSafeUrl('file:///etc/passwd', 'link', base), null);
  assert.equal(resolveSafeUrl('file:///etc/passwd', 'image', base), null);
  assert.equal(resolveSafeUrl(' ', 'link', base), null);
  assert.equal(resolveSafeUrl('', 'link', base), null);
});
