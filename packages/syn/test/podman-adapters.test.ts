import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { containerExists, inspectNetwork, volumesWithOwner } from '../src/podman-adapters.js'

await test('Podman resource discovery verifies labels and distinguishes missing containers', async () => {
  const directory = await mkdtemp(join(process.cwd(), '.tmp-podman-adapters-'))
  const bin = join(directory, 'bin')
  const originalPath = process.env['PATH']
  await mkdir(bin)
  await writeFile(
    join(bin, 'podman'),
    [
      '#!/bin/sh',
      'if [ "$1" = volume ] && [ "$2" = ls ] && [ "$4" = "label=syn.owner=shared" ]; then printf "owned\\n"; exit 0; fi',
      'if [ "$1" = volume ] && [ "$2" = inspect ] && [ "$3" = owned ]; then printf \'[{"Name":"owned","Labels":{"syn.owner":"shared"}}]\'; exit 0; fi',
      'if [ "$1" = network ] && [ "$2" = inspect ]; then printf \'[{"name":"syn-shared","labels":{"syn.owner":"shared"}}]\'; exit 0; fi',
      'if [ "$1" = container ] && [ "$2" = exists ] && [ "$3" = present ]; then exit 0; fi',
      'if [ "$1" = container ] && [ "$2" = exists ] && [ "$3" = missing ]; then exit 1; fi',
      'if [ "$1" = container ] && [ "$2" = exists ] && [ "$3" = broken ]; then echo unavailable >&2; exit 125; fi',
      'exit 2',
      '',
    ].join('\n'),
    { mode: 0o755 }
  )
  await chmod(join(bin, 'podman'), 0o755)
  process.env['PATH'] = `${bin}:${originalPath ?? ''}`
  try {
    assert.deepEqual(await volumesWithOwner(null, 'syn.owner', 'shared'), ['owned'])
    assert.deepEqual((await inspectNetwork(null, 'syn-shared'))?.labels, { 'syn.owner': 'shared' })
    assert.equal(await containerExists(null, 'present'), true)
    assert.equal(await containerExists(null, 'missing'), false)
    assert.match(String(await containerExists(null, 'broken')), /unavailable/)
  } finally {
    if (originalPath === undefined) delete process.env['PATH']
    else process.env['PATH'] = originalPath
    await rm(directory, { recursive: true, force: true })
  }
})
