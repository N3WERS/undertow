/**
 * S18: регрессия на двойную перекодировку yandexMatch.ts.
 *
 * Раньше в BAD_VERSION вместо «минус» лежало `РјРёРЅСѓСЃ` (UTF-8 → cp1251 →
 * UTF-8), и русские минусовки переставали отсекаться при подборе звука:
 * вместо оригинала могла заиграть минус-версия. Тест фиксирует, что
 * «Кино — минус» отсекается, а нормальное название — нет.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BAD_VERSION } from './yandexMatch.ts'

test('S18: BAD_VERSION отсекает русские минус-версии', () => {
  assert.equal(BAD_VERSION.test('Кино — минус'), true)
  assert.equal(BAD_VERSION.test('Кино - Минус'), true)
  // mojibake-строка из повреждённого файла больше не должна быть «валидной»
  assert.equal(BAD_VERSION.test('РјРёРЅСѓСЃ'), false)
})

test('S18: оригинальные названия не считаются плохой версией', () => {
  assert.equal(BAD_VERSION.test('Группа крови'), false)
  assert.equal(BAD_VERSION.test('Кино — Звезда по имени Солнце'), false)
})
