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
