import test from 'node:test'
import assert from 'node:assert/strict'
import { activity, measures, outcome, started, summary, type Play } from './activity'
import type { FlowSkipReason } from '../../shared/types'

function scenario(reason: FlowSkipReason, rejected: Partial<Play>, next: Partial<Play>[]) {
  const a = activity('B')
  const add = (data: Partial<Play>, manual = false) => {
    const p = started(a, 'auto', undefined, 'private', 'private', manual)!
    return Object.assign(p, {length:180}, data)
  }
  outcome(a, 'private', 'skipped', 5, add(rejected).playId, reason)
  add({artist:4, band:0, liked:true, outcome:'completed', seconds:180}, true)
  for (const data of next) add({outcome:'completed', seconds:178, ...data})
  assert.doesNotMatch(JSON.stringify(summary(a)), /private/)
  return measures(a).corrections[reason]
}

test('Flow 4.0.1 / two plays of the same artist or era cannot fix those complaints', () => {
  assert.equal(scenario('tired', {artist:1}, [{artist:1},{artist:1}]).hit, 0)
  assert.equal(scenario('old', {band:2}, [{band:2},{band:2}]).hit, 0)
  assert.equal(scenario('old', {band:2}, [{band:2},{band:0}]).hit, 1)
  assert.equal(scenario('tired', {artist:1}, [{artist:1}]).pending, 1)
  assert.equal(scenario('mood', {}, [{},{}]).hit, 0)
  assert.equal(scenario('tooCalm', {}, [{},{}]).hit, 0)
})

test('Flow 4.0.1 / measured changes and confirmation stay separate, including unknown colour', () => {
  const better = scenario('tooEnergetic', {energy:0.9}, [{energy:0.89}, {energy:0.3}])
  assert.equal(better.hit, 1)
  assert.equal(better.confirmed, 0)
  assert.equal(scenario('tooCalm', {energy:0.2}, [{energy:0.6, liked:true}]).confirmed, 1)
  assert.equal(scenario('mood', {mood:'melancholy'}, [{energy:0.1},{energy:0.2}]).unknown, 1)
  assert.equal(scenario('mood', {mood:'melancholy'}, [{valence:0.25}]).hit, 1)
  assert.equal(scenario('genre', {genre:'rock'}, [{genre:'rock'},{genre:'pop'}]).hit, 1)
  assert.equal(scenario('tired', {participants:['private']},
    [{participants:['guest','private']},{participants:['private']}]).miss, 1)
  assert.equal(scenario('old', {band:2}, [{band:0, outcome:'skipped'}, {band:2}]).miss, 1)
  assert.equal(scenario('old', {band:2}, [{band:2}, {band:2}, {band:0}]).hit, 0)
})
