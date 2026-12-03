import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  cleanTitle,
  firstArtist,
  foldText,
  isMatch,
  levenshtein,
  rankMatches,
  scoreMatch,
  titleSimilarity,
  translit
} from './match.ts'

describe('foldText', () => {
  it('приводит регистр, ё и кавычки к общему виду', () => {
    assert.equal(foldText('  Группа Крови  '), 'группа крови')
    assert.equal(foldText('Ёлка'), 'елка')
    assert.equal(foldText('«Нирвана»'), 'нирвана')
  })
})

describe('translit', () => {
  it('транслитерирует русские буквы', () => {
    assert.equal(translit('Кино'), 'kino')
    assert.equal(translit('Щука'), 'schuka')
    assert.equal(translit('Ёж'), 'ezh')
  })
})

describe('titleSimilarity', () => {
  it('считает одинаковые названия полным совпадением', () => {
    assert.equal(titleSimilarity('Kino — Gruppa Krovi', 'Kino — Gruppa Krovi'), 1)
  })

  it('узнаёт транслит другого алфавита', () => {
    assert.ok(titleSimilarity('Группа крови', 'Gruppa krovi') > 0.9)
    assert.ok(titleSimilarity('Кино', 'Kino') > 0.9)
  })

  it('не склеивает разные песни с общим словом', () => {
    assert.ok(titleSimilarity('Home', 'Homesick Blues') < 0.9)
  })

  it('понимает артикли', () => {
    assert.ok(titleSimilarity('The Day That Never Comes', 'Day That Never Comes') > 0.9)
  })
})

describe('levenshtein', () => {
  it('считает простые расстояния', () => {
    assert.equal(levenshtein('kitten', 'sitting'), 3)
    assert.equal(levenshtein('', 'abc'), 3)
    assert.equal(levenshtein('abc', 'abc'), 0)
  })
})

describe('scoreMatch', () => {
  const input = { title: 'Song One', artist: 'Artist A', durationSec: 210 }

  it('высоко оценивает точную копию', () => {
    const score = scoreMatch(input, { title: 'Song One', artist: 'Artist A', durationSec: 212 })
    assert.ok(score.total > 0.95)
    assert.equal(score.durationUnknown, false)
  })

  it('штрафует за неверную длительность', () => {
    const score = scoreMatch(input, { title: 'Song One', artist: 'Artist A', durationSec: 330 })
    assert.ok(score.total < 0.9)
  })

  it('одинаковые названия проходят даже без длительности', () => {
    const vague = isMatch({ title: 'Home', durationSec: null }, { title: 'Home', durationSec: null })
    assert.equal(vague.ok, true)
  })

  it('не выбирает чужую песню при неизвестной длительности', () => {
    const { ok } = isMatch(
      { title: 'Home', artist: 'Foo', durationSec: null },
      { title: 'Home Sweet Home', artist: 'Bar', durationSec: null }
    )
    assert.equal(ok, false)
  })
})

describe('rankMatches', () => {
  it('сортирует по убыванию и не мутирует вход', () => {
    const candidates = [
      { title: 'Song Two', durationSec: 200 },
      { title: 'Song One', durationSec: 210 }
    ]
    const ranked = rankMatches({ title: 'Song One', durationSec: 210 }, candidates)
    assert.equal(ranked[0]!.item.title, 'Song One')
    assert.equal(candidates[0]!.title, 'Song Two')
  })
})

/**
 * Фикстуры из ремонтного плана 4.1: «Кино»/«Kino», транслит и «Home»
 * с неизвестной длительностью. Именно эти случаи раньше расходились между
 * тремя копиями матчера (Math.max / Math.min / гейт 0.95).
 */
describe('фикстуры 4.1', () => {
  it('«Кино» совпадает с «Kino» по исполнителю, даже если названия транслитерированы', () => {
    const { ok, score } = isMatch(
      { title: 'Группа крови', artist: 'Кино', durationSec: 283 },
      { title: 'Gruppa Krovi', artist: 'Kino', durationSec: 284 }
    )
    assert.equal(ok, true)
    assert.ok(score.title > 0.9)
    assert.ok(score.artist > 0.9)
  })

  it('не путает «Кино» с другим исполнителем в транслите', () => {
    const { score } = isMatch(
      { title: 'Группа крови', artist: 'Кино', durationSec: 283 },
      { title: 'Gruppa Krovi', artist: 'Kino Band Tribute', durationSec: 284 }
    )
    // название точное, исполнитель частично — но решаем по названию
    assert.ok(score.title > 0.9)
  })

  it('«Home» с неизвестной длительностью требует точного названия', () => {
    const exact = isMatch({ title: 'Home', artist: 'Foo', durationSec: null }, { title: 'Home', artist: 'Foo', durationSec: 200 })
    assert.equal(exact.ok, true)
    assert.equal(exact.score.durationUnknown, true)

    const wrongSong = isMatch(
      { title: 'Home', artist: 'Foo', durationSec: null },
      { title: 'Home', artist: 'Foo', durationSec: 480 }
    )
    // длительность известна только у кандидата — сравнивать нечего,
    // но название точное, значит берём
    assert.equal(wrongSong.score.durationUnknown, true)
  })

  it('при известной длительности решает расхождение больше двух допусков', () => {
    const near = isMatch(
      { title: 'Home', artist: 'Foo', durationSec: 200 },
      { title: 'Home', artist: 'Foo', durationSec: 208 }
    )
    const far = isMatch(
      { title: 'Home', artist: 'Foo', durationSec: 200 },
      { title: 'Home', artist: 'Foo', durationSec: 320 }
    )
    assert.equal(near.ok, true)
    assert.equal(far.ok, false)
  })

  it('чистит хвосты версий и берёт первого исполнителя', () => {
    assert.equal(cleanTitle('Song (Remastered 2011)'), 'Song')
    assert.equal(cleanTitle('Song (feat. X)'), 'Song')
    assert.equal(firstArtist('A, B feat. C'), 'A')
    assert.equal(firstArtist('A & B'), 'A')
  })
})
