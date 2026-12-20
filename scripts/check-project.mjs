#!/usr/bin/env node
/**
 * Deterministic, dependency-free source, package and workflow contract checks.
 *
 * Discovering source files avoids a hand-maintained npm script that silently
 * stops checking newly added tests or maintenance scripts. The remaining
 * checks protect the package boundary and the repository's CI supply chain.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { extname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isPackageExportIncluded, isPinnedActionReference, isSafePackageExportTarget } from './project-contracts.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const sourceRoots = [
  'index.js',
  'client.js',
  'client.delete-dialog.js',
  'client.trash-manager.js',
  'attachment-cleanup.js',
  'attachment-reference-inventory.js',
  'attachment-tracking.js',
  'session-controller-agent-registry.js',
  'session-artifacts.js',
  'session-artifact-locator.js',
  'session-artifact-operations.js',
  'session-workspace-accounting.js',
  'session-lock.js',
  'session-audit.js',
  'session-filesystem.js',
  'session-trash-index.js',
  'session-trash-maintenance.js',
  'session-trash-transactions.js',
  'session-delete-transactions.js',
  'session-capabilities.js',
  'session-agent-lifecycle.js',
  'session-host-metadata.js',
  'scripts',
  'test',
]
const ignoredDirectories = new Set(['.git', 'node_modules', 'artifacts'])
const sourceExtensions = new Set(['.cjs', '.js', '.mjs'])
const files = []
const failures = []
const parsedJson = new Map()

function addFailure(file, output) {
  failures.push({ file, output })
}

function collect(path) {
  const entries = readdirSync(path, { withFileTypes: true })
    .sort((left, right) => left.name.localeCompare(right.name))
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (!ignoredDirectories.has(entry.name)) collect(join(path, entry.name))
      continue
    }
    if (entry.isFile() && sourceExtensions.has(extname(entry.name))) {
      files.push(join(path, entry.name))
    }
  }
}

function collectWorkflowFiles(path, result = []) {
  if (!existsSync(path)) return result
  for (const entry of readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const child = join(path, entry.name)
    if (entry.isDirectory()) collectWorkflowFiles(child, result)
    else if (entry.isFile() && ['.yml', '.yaml'].includes(extname(entry.name))) result.push(child)
  }
  return result
}

for (const entry of sourceRoots) {
  const path = join(root, entry)
  if (extname(entry)) files.push(path)
  else if (existsSync(path)) collect(path)
  else addFailure(entry, 'Required source directory is missing.')
}
files.sort((left, right) => relative(root, left).localeCompare(relative(root, right)))

for (const file of files) {
  const result = spawnSync(process.execPath, ['--check', file], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 1024 * 1024,
  })
  if (result.error || result.status !== 0) {
    addFailure(relative(root, file), [result.stdout, result.stderr, result.error?.message].filter(Boolean).join('\n').trim())
  }
}

for (const path of ['package.json', 'locale/en.json', 'locale/zh.json']) {
  try {
    parsedJson.set(path, JSON.parse(readFileSync(join(root, path), 'utf8')))
  } catch (error) {
    addFailure(path, error instanceof Error ? error.message : String(error))
  }
}

const manifest = parsedJson.get('package.json')
if (manifest) {
  const version = typeof manifest.version === 'string' ? manifest.version : ''
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)) {
    addFailure('package.json', 'version must be a valid SemVer version.')
  }
  if (manifest.private === true) addFailure('package.json', 'The published package must not be private.')
  if (manifest.type !== 'module') addFailure('package.json', 'The runtime package must declare type=module.')
  if (manifest.engines?.node !== '^24.22.3 || >=26.13.1') {
    addFailure('package.json', 'engines.node must match the current DSH runtime: ^24.22.3 || >=26.13.1.')
  }
  if (manifest.engines?.dsh !== '>=0.3.0-rc.4 <0.4.0') {
    addFailure('package.json', 'engines.dsh must target the current DSH 0.3 line: >=0.3.0-rc.4 <0.4.0.')
  }
  const repositoryUrl = String(manifest.repository?.url ?? '')
    .replace(/^git\+/, '')
    .replace(/\.git$/, '')
    .replace(/\/$/, '')
  if (repositoryUrl !== 'https://github.com/jack-001-a/deepseek-harness-session-delete') {
    addFailure('package.json', 'repository.url must point to the canonical GitHub repository.')
  }

  const packageFiles = Array.isArray(manifest.files) ? manifest.files : []
  const requiredPackageFiles = [
    'index.js', 'client.js', 'cordis.patch.yml', 'locale/*.json', 'icon.svg',
    'session-artifact-locator.js', 'session-artifact-operations.js',
    'README.md', 'CHANGELOG.md', 'LICENSE', 'CONTRIBUTING.md', 'SECURITY.md', 'docs/**',
  ]
  for (const path of requiredPackageFiles) {
    if (!packageFiles.includes(path)) addFailure('package.json', 'files must include ' + path + '.')
  }

  const exports = manifest.exports && typeof manifest.exports === 'object' ? manifest.exports : {}
  if (!Object.keys(exports).length) addFailure('package.json', 'At least one package export must be declared.')
  for (const [name, target] of Object.entries(exports)) {
    if (!isSafePackageExportTarget(target)) {
      addFailure('package.json', 'Export ' + name + ' must use a safe package-relative file target.')
      continue
    }
    if (!isPackageExportIncluded(target, packageFiles)) {
      addFailure('package.json', 'Export ' + name + ' is not covered by the package files allowlist: ' + target + '.')
    }
    const probe = target.replaceAll('*', 'en')
    if (!existsSync(join(root, probe.slice(2)))) {
      addFailure('package.json', 'Export ' + name + ' points to a missing file: ' + target + '.')
    }
  }
}

const en = parsedJson.get('locale/en.json')
const zh = parsedJson.get('locale/zh.json')
if (en && zh) {
  const enMeta = en.meta && typeof en.meta === 'object' ? en.meta : {}
  const zhMeta = zh.meta && typeof zh.meta === 'object' ? zh.meta : {}
  const enKeys = Object.keys(enMeta).sort()
  const zhKeys = Object.keys(zhMeta).sort()
  if (JSON.stringify(enKeys) !== JSON.stringify(zhKeys)) {
    addFailure('locale', 'English and Chinese metadata dictionaries must expose identical keys.')
  }
  for (const key of enKeys) {
    if (typeof enMeta[key] !== 'string' || !enMeta[key].trim()) {
      addFailure('locale/en.json', 'meta.' + key + ' must be a non-empty string.')
    }
    if (typeof zhMeta[key] !== 'string' || !zhMeta[key].trim()) {
      addFailure('locale/zh.json', 'meta.' + key + ' must be a non-empty string.')
    }
  }
}

const workflowFiles = collectWorkflowFiles(join(root, '.github', 'workflows'))
if (workflowFiles.length === 0) addFailure('.github/workflows', 'At least one workflow file is required.')
for (const file of workflowFiles) {
  const path = relative(root, file)
  const source = readFileSync(file, 'utf8')
  if (!/^\s*permissions\s*:/m.test(source)) {
    addFailure(path, 'Declare an explicit least-privilege permissions block.')
  }
  if (/^\s*permissions:\s*write-all\s*$/m.test(source)) {
    addFailure(path, 'permissions: write-all is not allowed.')
  }
  const usesPattern = /^\s*uses:\s*([^\s#]+)\s*(?:#.*)?$/gm
  for (const match of source.matchAll(usesPattern)) {
    const reference = match[1]
    if (!isPinnedActionReference(reference)) {
      addFailure(path, 'Use a safe local path or a GitHub Action pinned to a full 40-character commit SHA: ' + reference + '.')
    }
  }
}

if (failures.length > 0) {
  for (const failure of failures) {
    process.stderr.write('\n[check] ' + failure.file + '\n' + failure.output + '\n')
  }
  process.exitCode = 1
} else {
  process.stdout.write(
    'Project checks passed (' + files.length + ' JavaScript files, ' + workflowFiles.length + ' workflows).\n',
  )
}
