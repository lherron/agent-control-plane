/**
 * Prune stale nested copies of dependencies pinned by exact root overrides.
 *
 * `bun install` does not reliably remove a nested copy written for an older,
 * floating declaration. TypeScript resolves from the nearest node_modules, so
 * that stale copy can shadow the root even after manifests and bun.lock agree.
 * Only nested copies whose installed version differs from the root resolution
 * are removed. Under bun's isolated linker there is no root copy, so the pinned
 * version stands in for it, and a stale store entry goes whole: an install
 * leaves old ones behind, and the deployment coherence check refuses them.
 * Matching copies and ungoverned dependencies are left alone.
 */
import { readFile, rm } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve } from 'node:path'

function parseRoot(argv: string[]): string {
  const flag = argv.indexOf('--root')
  if (flag === -1) {
    return resolve(import.meta.dir, '..')
  }

  const value = argv[flag + 1]
  if (!value) {
    throw new Error('--root requires a directory')
  }
  return resolve(value)
}

const repoRoot = parseRoot(process.argv)
const skippedDirectories = new Set(['.git', 'coverage', 'dist', 'tmp'])
const exactVersion = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z-.]+)?$/

type PackageJson = { overrides?: unknown; version?: unknown }

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {}
  }
  return value as Record<string, unknown>
}

async function readVersion(packageDir: string): Promise<string | undefined> {
  try {
    const manifest = JSON.parse(
      await readFile(join(packageDir, 'package.json'), 'utf8')
    ) as PackageJson
    return typeof manifest.version === 'string' ? manifest.version : undefined
  } catch {
    return undefined
  }
}

async function governedDependencies(): Promise<[dependency: string, pinned: string][]> {
  const manifest = JSON.parse(await readFile(join(repoRoot, 'package.json'), 'utf8')) as PackageJson
  return Object.entries(asRecord(manifest.overrides))
    .filter(
      (entry): entry is [string, string] =>
        typeof entry[1] === 'string' && exactVersion.test(entry[1])
    )
    .sort(([left], [right]) => left.localeCompare(right))
}

/** The whole `.bun/<name>@<version>` store entry when the copy is that entry's own package. */
function removalTarget(copy: string, dependency: string): string {
  const nodeModules = copy.slice(0, -(dependency.length + 1))
  const entry = dirname(nodeModules)
  return basename(dirname(entry)) === '.bun' &&
    basename(entry).startsWith(`${dependency.replaceAll('/', '+')}@`)
    ? entry
    : copy
}

// Index each nested node_modules once, including Bun's hidden store and
// symlinked entries. Never follow a directory link into another checkout.
function nestedModuleDirectories(): Map<string, string[]> {
  const directories = new Map<string, string[]>()
  const glob = new Bun.Glob('**/node_modules/*')
  for (const path of glob.scanSync({ cwd: repoRoot, dot: true, onlyFiles: false })) {
    const parent = dirname(path)
    if (parent === 'node_modules') continue
    if (parent.split('/').some((part) => skippedDirectories.has(part))) continue
    const name = basename(path)
    const matches = directories.get(name) ?? []
    matches.push(parent)
    directories.set(name, matches)
  }
  return directories
}

const checkOnly = process.argv.includes('--check')
const dependencies = await governedDependencies()
const directories = nestedModuleDirectories()
let staleCount = 0

for (const [dependency, pinned] of dependencies) {
  const rootVersion = (await readVersion(join(repoRoot, 'node_modules', dependency))) ?? pinned
  // Scoped dependencies share their @scope directory.
  const scopeOrName = dependency.split('/', 1)[0] ?? dependency
  for (const parent of (directories.get(scopeOrName) ?? []).sort()) {
    const copy = join(repoRoot, parent, dependency)
    const version = await readVersion(copy)
    const where = relative(repoRoot, copy)

    // An earlier removal can have taken this copy with its store entry.
    if (version === undefined || version === rootVersion) {
      continue
    }

    staleCount += 1
    console.log(`[doctor] ${where}@${version} shadows root ${dependency}@${rootVersion}`)
    if (!checkOnly) {
      await rm(removalTarget(copy, dependency), { recursive: true, force: true })
    }
  }
}

if (staleCount === 0) {
  console.log(
    `Workspace doctor: no stale nested copies of ${dependencies.length} pinned dependencies.`
  )
  process.exit(0)
}

if (checkOnly) {
  console.error(
    `Workspace doctor: ${staleCount} stale nested copy(ies) shadow the root resolution. Run \`just doctor\` to prune them.`
  )
  process.exit(1)
}

console.log(`Workspace doctor: pruned ${staleCount} stale nested copy(ies).`)
