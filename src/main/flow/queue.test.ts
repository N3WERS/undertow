import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// Each variant needs a clean profile: the provider and playlist caches live for the process.
for (const variant of ['A', 'B']) {
  test('Flow 4.0.1 / queue, playback and feedback in an isolated profile ' + variant, () => {
    const runner = fileURLToPath(new URL('../../../scripts/run-tests.ts', import.meta.url))
    const scenarios = fileURLToPath(new URL('./queue.scenarios.ts', import.meta.url))
    execFileSync(process.execPath, ['--experimental-strip-types', runner, scenarios], {
      env: {...process.env, UNDERTOW_FLOW:variant}, encoding:'utf8', timeout:60_000
    })
  })
}
