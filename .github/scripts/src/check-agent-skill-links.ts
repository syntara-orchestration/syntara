#!/usr/bin/env node
import { lstat, readdir, readlink, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, posix, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Repository root derived from this checker's source location. */
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
/** Directory containing canonical skill definitions. */
const agentSkillsDirectory = resolve(repositoryRoot, '.agents/skills')
/** Directory containing Claude's symlinked skill entries. */
const claudeSkillsDirectory = resolve(repositoryRoot, '.claude/skills')
/** True on Windows, where default checkouts materialize symlinks as plain files. */
const isWindows = process.platform === 'win32'

/** Return true when a filesystem error indicates that a path does not exist. */
function isMissingPath(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

/** Return true when a path resolves to a directory. */
async function isDirectory(directoryPath: string): Promise<boolean> {
  try {
    return (await stat(directoryPath)).isDirectory()
  } catch (error) {
    if (isMissingPath(error)) {
      return false
    }
    throw error
  }
}

/** Return true when a skill directory contains a regular `SKILL.md` file. */
async function hasSkillFile(skillDirectory: string): Promise<boolean> {
  try {
    return (await stat(resolve(skillDirectory, 'SKILL.md'))).isFile()
  } catch (error) {
    if (isMissingPath(error)) {
      return false
    }
    throw error
  }
}

/** Return true when resolving a symlink fails because it is broken or loops. */
function isBrokenLink(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ELOOP')
}

/** Check every canonical skill against its Claude symlink and report mismatches. */
async function main(): Promise<void> {
  /** Paths to canonical skill directories, keyed by skill name. */
  const skillDirectories = new Map<string, string>()
  /** Collected errors printed together so one run reports every broken link. */
  const errors: string[] = []
  /** Claude entries that checked out as plain files instead of symlinks. */
  const plainFileEntries: string[] = []

  if (!(await isDirectory(agentSkillsDirectory))) {
    console.error(`Missing canonical skills directory: ${relative(repositoryRoot, agentSkillsDirectory)}`)
    process.exitCode = 1
    return
  }
  if (!(await isDirectory(claudeSkillsDirectory))) {
    console.error(`Missing Claude skills directory: ${relative(repositoryRoot, claudeSkillsDirectory)}`)
    process.exitCode = 1
    return
  }

  /** Entries in the canonical skills directory. */
  const agentEntries = await readdir(agentSkillsDirectory)
  for (const entry of agentEntries) {
    /** Candidate canonical skill directory represented by this entry. */
    const skillDirectory = resolve(agentSkillsDirectory, entry)
    if ((await isDirectory(skillDirectory)) && (await hasSkillFile(skillDirectory))) {
      skillDirectories.set(entry, skillDirectory)
    }
  }

  /** Existing Claude entries used to catch stale or extra skill links. */
  const claudeEntries = new Set(await readdir(claudeSkillsDirectory))
  for (const [name, skillDirectory] of [...skillDirectories.entries()].sort(([left], [right]) =>
    left.localeCompare(right)
  )) {
    /** Expected Claude link path for this canonical skill. */
    const linkPath = resolve(claudeSkillsDirectory, name)
    const relativeLinkPath = relative(repositoryRoot, linkPath)

    if (!claudeEntries.has(name)) {
      errors.push(`Missing Claude skill symlink: ${relativeLinkPath}`)
      continue
    }

    const linkInfo = await lstat(linkPath)
    if (!linkInfo.isSymbolicLink()) {
      if (isWindows) {
        plainFileEntries.push(relativeLinkPath)
        continue
      }
      errors.push(`Claude skill entry is not a symlink: ${relativeLinkPath}`)
      continue
    }

    /** Required direct relative target from `.claude/skills` to `.agents/skills`. */
    const expectedTarget = posix.join('..', '..', '.agents', 'skills', name)
    const actualTarget = await readlink(linkPath)
    if (isAbsolute(actualTarget) || actualTarget !== expectedTarget) {
      errors.push(`${relativeLinkPath} must link to ${expectedTarget}, found ${actualTarget}`)
      continue
    }

    try {
      const resolvedLink = await realpath(linkPath)
      const resolvedSkill = await realpath(skillDirectory)
      if (resolvedLink !== resolvedSkill) {
        errors.push(`Claude skill symlink resolves to the wrong source: ${relativeLinkPath}`)
      }
    } catch (error) {
      if (isBrokenLink(error)) {
        errors.push(`Broken Claude skill symlink: ${relativeLinkPath}`)
        continue
      }
      throw error
    }
  }

  for (const name of [...claudeEntries].sort()) {
    if (!skillDirectories.has(name)) {
      errors.push(
        `Claude skill link has no canonical skill: ${relative(repositoryRoot, resolve(claudeSkillsDirectory, name))}`
      )
    }
  }

  // Windows checkouts with the default core.symlinks=false materialize the
  // tracked symlinks as plain files, so the symlink contract cannot be
  // verified locally. Warn and pass so `make lint` stays usable; CI and other
  // platforms still enforce the links.
  if (plainFileEntries.length > 0) {
    console.warn(
      `Skipping Claude skill symlink check on Windows: ${plainFileEntries.length} ` +
        `entr${plainFileEntries.length === 1 ? 'y is' : 'ies are'} a plain file, not a symlink ` +
        `(${plainFileEntries.join(', ')}).`
    )
    console.warn('Windows checkouts materialize tracked symlinks as plain files unless Git symlink support is enabled.')
    console.warn(
      'To enable it: turn on Windows Developer Mode (or run Git with administrator privileges), ' +
        'set "git config --global core.symlinks true", then re-checkout the repository.'
    )
    return
  }

  if (errors.length > 0) {
    console.error('Claude skill link check failed:')
    for (const error of errors) {
      console.error(`- ${error}`)
    }
    process.exitCode = 1
    return
  }

  console.log(`Verified ${skillDirectories.size} Claude skill symlinks to .agents/skills.`)
}

void main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
