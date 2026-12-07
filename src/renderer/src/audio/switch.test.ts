import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  canCommitSwitch,
  commitAction,
  incomingPlayable,
  otherSlot,
  retryShouldApply,
  shouldPauseLoser,
  steadyGainTargets,
  trimQueueOverflow,
  watchdogShouldFire,
  type IncomingState,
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

describe('retryShouldApply (A-02)', () => {
  const base = {
    destroyed: false,
    playing: true,
    token: 5,
    currentToken: 5,
    trackId: 'a',
    currentId: 'a'
  }

  it('ретрай текущего трека применяется', () => {
    assert.equal(retryShouldApply(base), true)
  })

  it('пауза во время 35-секундного resolve снимает ретрай — звук не включится «на паузе»', () => {
    assert.equal(retryShouldApply({ ...base, playing: false }), false)
  })

  it('смена трека/переключение очереди снимает ретрай', () => {
    assert.equal(retryShouldApply({ ...base, currentId: 'b' }), false)
    assert.equal(retryShouldApply({ ...base, currentToken: 6 }), false)
  })

  it('уничтоженный движок и пустой трек не ретраятся', () => {
    assert.equal(retryShouldApply({ ...base, destroyed: true }), false)
    assert.equal(retryShouldApply({ ...base, trackId: null }), false)
    assert.equal(retryShouldApply({ ...base, currentId: null }), false)
  })
})

describe('trimQueueOverflow (A-13)', () => {
  it('короткая очередь не трогается', () => {
    assert.deepEqual(trimQueueOverflow(10, 3, 500), { drop: 0, keep: 10, index: 3 })
  })

  it('переполнение срезает сыгранное начало и сохраняет играющий трек', () => {
    const trim = trimQueueOverflow(510, 20, 500)
    assert.deepEqual(trim, { drop: 10, keep: 500, index: 10 })
    // играющий трек (был 20) остаётся на индексе 10
    assert.equal(trim.index, 20 - trim.drop)
  })

  it('если играющий трек у начала очереди, режем хвост, а не голову', () => {
    const trim = trimQueueOverflow(510, 0, 500)
    assert.equal(trim.drop, 0)
    assert.equal(trim.index, 0)
    assert.equal(trim.keep, 500)
  })

  it('играющий трек в конце переполненной очереди никогда не теряется', () => {
    const trim = trimQueueOverflow(510, 509, 500)
    assert.equal(trim.index, 499)
    assert.equal(trim.drop, 10)
    assert.equal(trim.keep, 500)
  })

  it('вырожденные входы не ломают расчёт', () => {
    assert.deepEqual(trimQueueOverflow(0, -1, 0), { drop: 0, keep: 0, index: 0 })
    const trim = trimQueueOverflow(10, 9, Number.NaN)
    assert.equal(trim.index + trim.drop, 9)
  })
})

/** Входящий слот в «живом» состоянии — база для тестов коммита. */
const okIncoming: IncomingState = {
  loadedId: 'a',
  error: false,
  readyState: 4,
  paused: false
}

const commitGuard = (
  patch: Partial<SwitchGuard & { incoming: IncomingState }> = {}
): SwitchGuard & { incoming: IncomingState } => ({
  ...okGuard,
  ...patch,
  incoming: patch.incoming ?? okIncoming
})

describe('incomingPlayable: входящий слот реально звучит', () => {
  it('валидный поток, данные есть, элемент не на паузе', () => {
    assert.equal(incomingPlayable(okIncoming, 'a'), true)
  })

  it('слот освобождён обработчиком ошибки — не играет', () => {
    assert.equal(incomingPlayable({ ...okIncoming, loadedId: null }, 'a'), false)
  })

  it('в слоте другой трек (перезаписан) — не играет', () => {
    assert.equal(incomingPlayable({ ...okIncoming, loadedId: 'z' }, 'a'), false)
  })

  it('MEDIA_ERR_* на элементе — не играет', () => {
    assert.equal(incomingPlayable({ ...okIncoming, error: true }, 'a'), false)
  })

  it('readyState < 2: play() ещё не дал звука', () => {
    assert.equal(incomingPlayable({ ...okIncoming, readyState: 1 }, 'a'), false)
  })

  it('элемент на паузе (play() отменили подменой src) — не играет', () => {
    assert.equal(incomingPlayable({ ...okIncoming, paused: true }, 'a'), false)
  })

  it('без ожидаемого id коммитить нечего', () => {
    assert.equal(incomingPlayable(okIncoming, null), false)
  })
})

describe('commitAction: судьба отложенного перехода', () => {
  it('живой входящий и та же очередь — коммитим', () => {
    assert.equal(commitAction(commitGuard()), 'commit')
  })

  it('входящий оборвался — пересобираем переход, а не включаем тишину', () => {
    assert.equal(commitAction(commitGuard({ incoming: { ...okIncoming, error: true } })), 'recover')
  })

  it('входящий на паузе — recover (баг «трек сменился, но не играет»)', () => {
    assert.equal(commitAction(commitGuard({ incoming: { ...okIncoming, paused: true } })), 'recover')
  })

  it('слот очищен ошибкой — recover', () => {
    assert.equal(commitAction(commitGuard({ incoming: { ...okIncoming, loadedId: null } })), 'recover')
  })

  it('очередь сдвинулась за время фейда — recover, а не залипший switching', () => {
    assert.equal(commitAction(commitGuard({ actualId: 'b' })), 'recover')
  })

  it('пауза пользователя — молчим', () => {
    assert.equal(commitAction(commitGuard({ playing: false })), 'skip')
  })

  it('новый переход/ручное переключение — старый таймер молчит', () => {
    assert.equal(commitAction(commitGuard({ currentToken: 8 })), 'skip')
  })

  it('уничтоженный движок — молчим', () => {
    assert.equal(commitAction(commitGuard({ destroyed: true })), 'skip')
  })
})
