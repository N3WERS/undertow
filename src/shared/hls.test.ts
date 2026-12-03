import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  absoluteOffset,
  isMasterPlaylist,
  parseAttributes,
  parseByteRange,
  parseMasterPlaylist,
  parseMediaPlaylist,
  rangeHeader,
  selectVariant
} from './hls.ts'

const MEDIA = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-TARGETDURATION:4
#EXT-X-MAP:URI="init.mp4"
#EXTINF:4.0,
seg0.m4s
#EXT-X-BYTERANGE:1000@2000
#EXTINF:4.0,
big.m4s
#EXT-X-BYTERANGE:500
#EXTINF:4.0,
big.m4s
#EXT-X-ENDLIST
`

describe('hls: атрибуты и плейлисты', () => {
  it('parseAttributes разбирает кавычки и запятые внутри значений', () => {
    const attrs = parseAttributes('BANDWIDTH=128000,CODECS="mp4a.40.2,avc1.4d401f",RESOLUTION=640x360')
    assert.equal(attrs.BANDWIDTH, '128000')
    assert.equal(attrs.CODECS, 'mp4a.40.2,avc1.4d401f')
    assert.equal(attrs.RESOLUTION, '640x360')
  })

  it('parseByteRange понимает offset и без него', () => {
    assert.deepEqual(parseByteRange('1200@0'), { length: 1200, offset: 0 })
    assert.deepEqual(parseByteRange('500'), { length: 500, offset: null })
    assert.equal(parseByteRange('abc'), null)
  })

  it('master-плейлист распознаётся и даёт варианты', () => {
    const master = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=64000,CODECS="mp4a.40.2"
low/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=128000,CODECS="mp4a.40.2"
high/index.m3u8
`
    assert.equal(isMasterPlaylist(master), true)
    const variants = parseMasterPlaylist(master, 'https://cdn.example/x/master.m3u8')
    assert.equal(variants.length, 2)
    assert.equal(variants[0].url, 'https://cdn.example/x/low/index.m3u8')
    assert.equal(variants[1].bandwidth, 128000)
  })

  it('selectVariant берёт лучший под лимитом и не падает без лимита', () => {
    const variants = [
      { url: 'a', bandwidth: 64000, codecs: null, resolution: null },
      { url: 'b', bandwidth: 128000, codecs: null, resolution: null },
      { url: 'c', bandwidth: 256000, codecs: null, resolution: null }
    ]
    assert.equal(selectVariant(variants)?.url, 'c')
    assert.equal(selectVariant(variants, 128000)?.url, 'b')
    assert.equal(selectVariant(variants, 1000)?.url, 'a')
    assert.equal(selectVariant([]), null)
  })

  it('медиа-плейлист: init, сегменты, BYTERANGE, ENDLIST', () => {
    const media = parseMediaPlaylist(MEDIA, 'https://cdn.example/x/index.m3u8')
    assert.equal(media.init?.url, 'https://cdn.example/x/init.mp4')
    assert.equal(media.segments.length, 3)
    assert.equal(media.segments[0].url, 'https://cdn.example/x/seg0.m4s')
    assert.equal(media.segments[0].range, null)
    assert.deepEqual(media.segments[1].range, { length: 1000, offset: 2000 })
    assert.deepEqual(media.segments[2].range, { length: 500, offset: null })
    assert.equal(media.durationSec, 12)
    assert.equal(media.endList, true)
    assert.equal(media.encrypted, false)
  })

  it('шифрование отлавливается, METHOD=NONE — нет', () => {
    const enc = parseMediaPlaylist('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k"\nseg.ts\n', 'https://a/b')
    assert.equal(enc.encrypted, true)
    const none = parseMediaPlaylist('#EXTM3U\n#EXT-X-KEY:METHOD=NONE\nseg.ts\n', 'https://a/b')
    assert.equal(none.encrypted, false)
  })

  it('absoluteOffset продолжает предыдущий диапазон', () => {
    assert.equal(absoluteOffset(null, { length: 10, offset: 0 }), 0)
    assert.equal(absoluteOffset(null, { length: 10, offset: null }), null)
    assert.equal(absoluteOffset({ length: 1000, offset: 2000 }, { length: 500, offset: null }), 3000)
    assert.equal(rangeHeader(3000, 500), '3000-3499')
  })
})
