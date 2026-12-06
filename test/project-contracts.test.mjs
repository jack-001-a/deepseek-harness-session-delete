import { test } from 'node:test'
import assert from 'node:assert/strict'

import { isPinnedActionReference } from '../scripts/project-contracts.mjs'

test('accepts a marketplace action pinned to a full commit SHA', () => {
  assert.equal(
    isPinnedActionReference('actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1'),
    true,
  )
})

test('accepts a directory-qualified action pinned to a full commit SHA', () => {
  assert.equal(
    isPinnedActionReference('github/codeql-action/init@915412ff23e8b7659517e607487dbeae018f2934'),
    true,
  )
})

test('accepts deeply nested action entry points with immutable references', () => {
  assert.equal(
    isPinnedActionReference('org/repo/path/to/action@0123456789abcdef0123456789abcdef01234567'),
    true,
  )
})

test('rejects mutable tags, branches and abbreviated commit hashes', () => {
  for (const reference of [
    'actions/checkout@v4',
    'actions/checkout@main',
    'actions/checkout@0123456789abcdef',
    'actions/checkout@refs/tags/v4',
  ]) {
    assert.equal(isPinnedActionReference(reference), false, reference)
  }
})

test('accepts normalized repository-local action paths', () => {
  assert.equal(isPinnedActionReference('./.github/actions/lint'), true)
  assert.equal(isPinnedActionReference('./.github/workflows/setup/action'), true)
})

test('rejects local action path traversal and non-normalized separators', () => {
  for (const reference of [
    './',
    './../outside',
    './.github/../../outside',
    '.\\.github\\actions\\lint',
    './.github//actions/lint',
    './.github/./actions/lint',
  ]) {
    assert.equal(isPinnedActionReference(reference), false, reference)
  }
})

test('rejects malformed and non-string action references', () => {
  for (const reference of ['', 'not-an-action', 'owner/repo', null, undefined, 42]) {
    assert.equal(isPinnedActionReference(reference), false)
  }
})
