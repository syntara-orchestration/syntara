import { execFileSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ESLint } from 'eslint'
import unicorn from 'eslint-plugin-unicorn'

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const sourceRoot = 'frontend/packages/syntara-ui/src/'
const sourceExtension = /\.(?:js|jsx|ts|tsx)$/i

export function collectAddedSourceFiles(repository, base, head) {
  const output = execFileSync('git', ['diff', '--no-renames', '--diff-filter=A', '--name-only', base, head, '--'], {
    cwd: repository,
    encoding: 'utf8',
  })

  return output
    .split(/\r?\n/)
    .map((file) => file.trim())
    .filter((file) => file.startsWith(sourceRoot) && sourceExtension.test(file))
}

export async function checkAddedSourceFilenames({ repository, base, head }) {
  const checkedFiles = collectAddedSourceFiles(repository, base, head)
  if (checkedFiles.length === 0) {
    return { checkedFiles, messages: [], errorCount: 0 }
  }

  const eslint = new ESLint({
    cwd: repository,
    overrideConfigFile: true,
    overrideConfig: [
      {
        files: [`${sourceRoot}**/*.{js,jsx,ts,tsx}`],
        plugins: { unicorn },
        rules: {
          'unicorn/filename-case': [
            'error',
            {
              case: 'kebabCase',
              ignore: ['^index\\.jsx$'],
              multipleFileExtensions: true,
            },
          ],
        },
      },
    ],
  })

  const results = await Promise.all(
    checkedFiles.map((file) => eslint.lintText('', { filePath: resolve(repository, file) }))
  )
  const messages = results.flatMap((result) =>
    result.flatMap(({ filePath, messages: fileMessages }) =>
      fileMessages.map((message) => ({
        filePath,
        ruleId: message.ruleId,
        message: message.message,
        severity: message.severity,
      }))
    )
  )

  return {
    checkedFiles,
    messages,
    errorCount: messages.filter(({ severity }) => severity === 2).length,
  }
}

function getArgument(args, name) {
  const index = args.indexOf(name)
  return index === -1 ? undefined : args[index + 1]
}

async function main() {
  const args = process.argv.slice(2)
  const base = getArgument(args, '--base')
  const head = getArgument(args, '--head')
  if (!base || !head) {
    throw new Error('Usage: node scripts/lint-new-source-filenames.mjs --base <ref> --head <ref>')
  }

  const result = await checkAddedSourceFilenames({ repository: repositoryRoot, base, head })
  if (result.checkedFiles.length === 0) {
    console.log('No added first-party source filenames to check.')
    return
  }

  for (const message of result.messages) {
    console.error(`${message.filePath}: ${message.message}`)
  }

  if (result.errorCount > 0) {
    process.exitCode = 1
    return
  }

  console.log(`Filename check passed for ${result.checkedFiles.length} added source file(s).`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
