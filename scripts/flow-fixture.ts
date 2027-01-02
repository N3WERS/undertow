export const fixture = `
export const calls = []
export const likes = []
export const history = []
export const styles = new Map()
export const cachedTagsOf = name => {
  const id = styles.get(name)
  return id ? [{id}] : []
}
export const cachedArtistsByGenre = () => []
export const pending = new Map()
export const feeds = new Map()
export const song = id => ({id:'yt:'+id,artist:'Artist '+id,title:'Song '+id,kind:'song',durationSec:180,playable:true,catalog:true,provider:'youtube'})
export const likedAt = {}
export const snapshot = () => ({likes,history,likedAt,playedAt:{}})
export const topChart = async () => ({items:Array.from({length:8},(_,i)=>song('chart'+i))})
export const relatedTracks = async id => {
  calls.push(id.startsWith('sc:') ? 'soundcloud' : 'UpNext')
  if(pending.has(id)) await pending.get(id)
  if(feeds.has(id)) return feeds.get(id)
  return Array.from({length:24},(_,i)=>{
    const t=song(id+'-'+i)
    if(styles.has('Artist '+id)) styles.set(t.artist,styles.get('Artist '+id))
    return t
  })
}
export const relatedSections = async () => {calls.push('Related'); return []}
export const musicSearchArtist = async () => null
export const musicSearchAll = async () => ({tracks:[song('genre')]})
export const musicArtist = async () => null
export const fillYears = async () => {calls.push('years');throw Error('must not wait for years')}
export const localSections = () => []
export const releases = []
export const list = async () => ({items:releases})
export const musicAlbum = async key => releases.find(item=>item.albumId===key)?.album
export const similarTracks = async () => {calls.push('yandex');return []}
export const similarArtists = async () => {calls.push('yandex');return []}
`
