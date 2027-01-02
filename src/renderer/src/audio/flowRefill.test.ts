import test from 'node:test'
import assert from 'node:assert/strict'
import { createFlowRefill } from './flowRefill'
import type { FlowMoreResult, Track } from '../../../shared/types'

const song = (id: string): Track => ({ id, title:id, artist:id, durationSec:180, playable:true, provider:'youtube', kind:'song' })
const success = (...ids: string[]): FlowMoreResult =>
  ({ tracks:ids.map(song), exhausted:false, retryable:false })
const empty = { tracks:[], exhausted:true, retryable:false }
const settled = () => new Promise(resolve => setImmediate(resolve))

function fixture(more: () => Promise<FlowMoreResult>) {
  const queue = new Set(['playing'])
  const stopped: string[] = []
  const refill = createFlowRefill({
    remaining: () => queue.size - 1, more,
    append: tracks => {
      const before = queue.size
      tracks.forEach(t => queue.add(t.id))
      void refill.request()
      return queue.size - before
    },
    drained: status => stopped.push(status)
  })
  return {queue, stopped, ...refill}
}

test('Flow refill coalesces queue events and ignores a late batch from a replaced session', async () => {
  function pendingBatch() {
    let resolve!: (batch: FlowMoreResult) => void
    const promise = new Promise<FlowMoreResult>(release => { resolve = release })
    return {promise, resolve}
  }
  const first = pendingBatch()
  const second = pendingBatch()
  let calls = 0
  const buffer = fixture(() => ++calls === 1 ? first.promise : second.promise)
  const pending = buffer.request()
  await buffer.request(true)
  assert.equal(calls, 1)
  buffer.reset()
  const next = buffer.request()
  first.resolve(success('stale'))
  await pending
  await buffer.request(true)
  assert.equal(calls, 2)
  second.resolve(success('1','2','3','4','5'))
  await next
  assert.deepEqual([...buffer.queue], ['playing','1','2','3','4','5'])
})

test('Flow refill retries duplicates, accepts a short batch, then fills the live buffer', async () => {
  const batches = [success('playing'), success('one'), success('one','two','three','four','five')]
  const buffer = fixture(async () => batches.shift()!)
  await buffer.request()
  await settled()
  assert.equal(batches.length, 0)
  assert.equal(buffer.queue.size, 6)
  assert.deepEqual(buffer.stopped, [])
})

test('Flow refill reaches source rotation on temporary exhaustion, without a busy loop', async t => {
  t.mock.timers.enable({apis:['setTimeout']})
  let calls = 0
  const buffer = fixture(async () => ++calls < 3 ? empty : success('1','2','3','4','5'))
  await buffer.request()
  for (const delay of [2500, 5000]) {
    t.mock.timers.tick(delay)
    await settled()
  }
  assert.equal(calls, 3)
  assert.equal(buffer.queue.size, 6)
  assert.deepEqual(buffer.stopped, [])
})

for (const status of ['error','exhausted'] as const) {
  test('Flow refill bounds retries and supports recovery after ' + status, async t => {
    t.mock.timers.enable({apis:['setTimeout']})
    let calls = 0
    const buffer = fixture(async () => {
      if (++calls > 4) return success('1','2','3','4','5')
      if (status === 'error') throw Error('offline')
      return empty
    })
    await buffer.request()
    for (const delay of [2500,5000,9000,60000]) {
      t.mock.timers.tick(delay)
      await settled()
    }
    assert.equal(calls, 4)
    assert.deepEqual(buffer.stopped, [status])
    await buffer.request(true)
    assert.equal(buffer.queue.size, 6)
  })
}

test('Flow refill rechecks the queue on retry and cancels pending timers on reset', async t => {
  t.mock.timers.enable({apis:['setTimeout']})
  let calls = 0
  const buffer = fixture(async () => { calls++; throw Error('offline') })
  await buffer.request()
  for (let i=0; i<5; i++) buffer.queue.add(String(i))
  t.mock.timers.tick(2500)
  await settled()
  assert.equal(calls, 1)
  buffer.queue.clear()
  buffer.queue.add('playing')
  await buffer.request(true)
  buffer.reset()
  t.mock.timers.tick(9000)
  await settled()
  assert.equal(calls, 2)
})
