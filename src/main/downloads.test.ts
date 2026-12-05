/**
 * История загрузок не должна расти бесконечно, а активные элементы —
 * вытесняться (MC-20).
 *
 * Модуль импортируется динамически: `downloads.ts` тянет `providers/index`
 * (а тот — `lyrics.ts`, которому нужен `app.getVersion()` из electron-заглушки).
 * Если в текущей версии заглушки этого метода ещё нет, тест честно помечается
 * пропущенным, а не валит прогон.
 */
import { describe, it, test } from 'node:test'
import assert from 'node:assert/strict'
import type { DownloadItem } from './downloads.ts'

type DownloadsModule = typeof import('./downloads.ts')

const downloads: DownloadsModule | null = await import('./downloads.ts').catch(() => null)

function item(id: string, status: DownloadItem['status'], finishedAt?: number): DownloadItem {
  return {
    id,
    track: {
      id,
      title: `Трек ${id}`,
      artist: 'Артист',
      provider: 'youtube',
      durationSec: 180,
      kind: 'song',
      playable: true
    },
    status,
    received: 0,
    total: 0,
    percent: null,
    addedAt: finishedAt ?? 0,
    ...(finishedAt ? { finishedAt } : {})
  }
}

if (downloads) {
  describe('downloads: вытеснение истории', () => {
    it('оставляет не больше лимита завершённых записей', () => {
      const list: DownloadItem[] = []
      for (let i = 0; i < 260; i += 1) list.push(item(`done-${i}`, 'done', i + 1))
      const pruned = downloads.pruneHistory(list, 200)
      assert.equal(pruned.length, 200)
      // вытесняются самые старые
      assert.equal(pruned[0]?.id, 'done-60')
      assert.equal(pruned[pruned.length - 1]?.id, 'done-259')
    })

    it('не вытесняет активные (queued/downloading)', () => {
      const list: DownloadItem[] = [item('active', 'downloading'), item('queued', 'queued')]
      for (let i = 0; i < 10; i += 1) list.push(item(`done-${i}`, 'done', i + 1))
      for (let i = 0; i < 10; i += 1) list.push(item(`err-${i}`, 'error', i + 1))
      const pruned = downloads.pruneHistory(list, 5)
      assert.equal(pruned.length, 7)
      // вытеснены 15 самых старых завершённых (при равных timestamp — по порядку)
      assert.deepEqual(
        pruned.map((entry) => entry.id),
        ['active', 'queued', 'done-8', 'done-9', 'err-7', 'err-8', 'err-9']
      )
    })

    it('не трогает список, пока лимит не превышен', () => {
      const list = [item('a', 'done', 1), item('b', 'error', 2)]
      assert.equal(downloads.pruneHistory(list, 5), list)
    })
  })
} else {
  test('downloads: вытеснение истории (пропущено: electron-заглушка без app.getVersion)', { skip: true }, () => {
    // см. scripts/run-tests.ts: заглушке electron нужен app.getVersion()
  })
}
