import test from 'node:test'
import assert from 'node:assert/strict'
import type { Track } from '../../shared/types'
import { chooseIntent, passiveIntent } from './intent'

test('Flow intent requires distinct, consistent passive evidence and responds to a choice immediately', () => {
  const song = (id: string): Track => ({id, title:id, artist:id, kind:'song', provider:'youtube', playable:true, durationSec:180})
  const read = (t: Track) => ({energy:t.id === 'soft' ? 0.1 : 0.9, brightness:0.4,
    confidence:t.id === 'weak' ? 0.1 : 1, bass:0.3, dynamics:0.3, rhythm:0.4, key:3, bpm:130})
  let intent = chooseIntent(song('soft'))
  const hear = (id: string) => { intent = passiveIntent(intent, song(id), read, t => t.title) }
  for (const id of ['one','one','weak','two']) hear(id)
  assert.equal(intent.focus[0].id, 'soft')
  hear('three')
  assert.deepEqual(intent.focus.map(t => t.id), ['one','two','three'])
  hear('four')
  hear('soft')
  hear('five')
  assert.deepEqual(intent.passive.map(t => t.id), ['five'])
  assert.deepEqual(chooseIntent(song('manual')).focus, [song('manual')])
})
