import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  canCommitSwitch,
  otherSlot,
  shouldPauseLoser,
  steadyGainTargets,
  watchdogShouldFire,
  type SwitchGuard
} from './switch.ts'

const okGuard: SwitchGuard = {
  token: 7,
  currentToken: 7,
  playing: true,
  destroyed: false,
  expectedId: 'a',
  actualId: 'a'
}

describe('canCommitSwitch', () => {
  it('коммитит готовое переключение', () => {
    assert.equal(canCommitSwitch(okGuard), true)
  })

  it('пауза посреди кроссфейда отменяет коммит (баг C-5)', () => {
    // ровно этот случай давал смену трека при «паузе»
    assert.equal(canCommitSwitch({ ...okGuard, playing: false }), false)
  })

  it('новый переход/пауза меняет токен — старый таймер молчит', () => {
    assert.equal(canCommitSwitch({ ...okGuard, currentToken: 8 }), false)
  })

  it('смена трека во время таймера отменяет коммит', () => {
    assert.equal(canCommitSwitch({ ...okGuard, actualId: 'b' }), false)
  })

  it('уничтоженный движок ничего не коммитит', () => {
    assert.equal(canCommitSwitch({ ...okGuard, destroyed: true }), false)
  })
})

describe('steadyGainTargets', () => {
  it('активный слот слышен, входящий — нет', () => {
    assert.deepEqual(steadyGainTargets(0), [1, 0])
    assert.deepEqual(steadyGainTargets(1), [0, 1])
  })
})

describe('watchdogShouldFire', () => {
  const base = {
    destroyed: false,
    token: 3,
    currentToken: 3,
    playing: true,
    retrying: false,
    trackChanged: false
  }

  it('срабатывает, пока трек грузится', () => {
    assert.equal(watchdogShouldFire(base), true)
  })

  it('пауза снимает сторож загрузки', () => {
    assert.equal(watchdogShouldFire({ ...base, playing: false }), false)
  })

  it('пауза через токен снимает уже поставленный setTimeout', () => {
    assert.equal(watchdogShouldFire({ ...base, currentToken: 4 }), false)
  })

  it('смена трека и идущий ретрай снимают сторож', () => {
    assert.equal(watchdogShouldFire({ ...base, trackChanged: true }), false)
    assert.equal(watchdogShouldFire({ ...base, retrying: true }), false)
  })
})

describe('shouldPauseLoser', () => {
  it('глушит старый слот, если он больше не активный', () => {
    assert.equal(shouldPauseLoser({ destroyed: false, token: 1, currentToken: 1, active: 1, loser: 0 }), true)
  })

  it('A→B→A: вернулись на старый слот — не глушим его', () => {
    assert.equal(shouldPauseLoser({ destroyed: false, token: 1, currentToken: 1, active: 0, loser: 0 }), false)
  })

  it('устаревший таймер (токен ушёл) не глушит ничего', () => {
    assert.equal(shouldPauseLoser({ destroyed: false, token: 1, currentToken: 2, active: 1, loser: 0 }), false)
  })
})

describe('otherSlot', () => {
  it('переключает слоты', () => {
    assert.equal(otherSlot(0), 1)
    assert.equal(otherSlot(1), 0)
  })
})
