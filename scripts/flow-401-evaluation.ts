// Run via scripts/run-tests.ts in an isolated profile. No real providers.
import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { seedRandom } from '../src/shared/rng.ts'
import { flushJsonWrites } from '../src/main/jsonStore.ts'
import { fixture } from './flow-fixture.ts'
const url='data:text/javascript,'+encodeURIComponent(fixture)
const hooks=registerHooks({
  resolve(specifier,context,next) {
    if (/\/(flow|flow-sources)\.ts$/.test(context.parentURL ?? '') &&
        ['./providers/youtube','./providers/soundcloud','./providers/yandex','./library','./releases','./recommend','./genres'].includes(specifier))
      return {url, shortCircuit:true}
    return next(specifier,context)
  }
})
const flow=await import('../src/main/flow.ts')
const {likes,song,feeds}=await import(url)
hooks.deregister()

const report=()=>JSON.parse(flow.diagnosticsAction('export'))
function catalog() {
  seedRandom(18)
  for(let i=0;i<12;i++) {
    const key='eval'+i
    likes.push(song(key))
    const candidates=Array.from({length:18},(_,j)=>song(key+'x'+j))
    feeds.set(key,candidates)
    for(const [j,t] of candidates.entries()){
      const x=j%2 ? 0.9 : 0.1
      flow.rememberSound(t.id,{energy:x,brightness:x,rhythm:x,bass:x,dynamics:x,bpm:100,key:2,confidence:1})
    }
  }
}

if (process.argv.includes('--flow-401-pilot')) {
  test('Flow 4.0.1 / ten synthetic pairs, rating, restart, delayed return and privacy', async t=>{
    t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,11,28,12)})
    catalog()
    let first
    for(let i=0;i<20;i++) {
      const q=(await flow.start({novelty:65}).catch(error=>{
        t.diagnostic('session '+(i+1)+' after '+flow.timeline(1000).length+' starts')
        throw error
      })).tracks.slice()
      await new Promise(resolve=>setImmediate(resolve))
      assert.equal(flow.info().pilot?.active,true)
      assert.equal(report().current.formula,undefined)
      assert.equal(report().trials.at(-1).variant,undefined)
      for(let j=0;j<10;j++) {
        const row=q[j]
        assert.ok(row)
        flow.setQueue(q,j)
        flow.notePlayed(row,false,'s'+i+'p'+j,row.id)
        flow.listen('completed',row,179)
        if (!first && !likes.includes(row)) first=row
        if(j===4) {
          flow.rate(1,1)
          assert.equal(flow.info().pilot?.rated,undefined)
        }
        if(q.length-j<4 && j<9)q.push(...(await flow.more()).tracks)
      }
      if(!i) {
        flow.flushFlowStores()
        await flushJsonWrites()
        assert.equal(flow.resume(true).info.automatic,10)
      }
      flow.rate(4,5)
      const trials=report().trials
      if(i%2) {
        assert.deepEqual(trials.slice(-2).map((p:{variant:string})=>p.variant).sort(),['A','B'])
      } else {
        assert.equal(trials.at(-1).variant,undefined)
      }
    }
    assert.equal(report().comparison.pairs,10)
    assert.equal(report().comparison.delta.first,0)
    assert.ok(first)
    t.mock.timers.tick(3*86400000)
    flow.signal('replay',first)
    t.mock.timers.tick(5*86400000)
    assert.equal(report().trials[0].measures.delayedReturns,1)
    assert.doesNotMatch(JSON.stringify(report()),/eval\d|yt:|https:|Artist /)
    flow.clearHistory()
    assert.equal(report().trials.length,0)
  })
} else {
  test('Flow 4.0.1 / control and shadow keep the same queue and training',async t=>{
    t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,11,28,12)})
    catalog()
    const q=(await flow.start({novelty:65})).tracks.slice()
    for(let i=0;i<12;i++) {
      flow.setQueue(q,i)
      flow.notePlayed(q[i],false,'play'+i)
      flow.listen('completed',q[i],178)
      if(q.length-i<4 && i<11)q.push(...(await flow.more()).tracks)
    }
    const result=report().current
    const queue=q.map(t=>t.id)
    t.diagnostic('replay='+JSON.stringify({queue,stream:flow.stream().map(t=>t.id),samples:flow.info().diagnostics?.samples}))
    t.diagnostic(JSON.stringify({formula:result.formula,decisions:result.decisions,shadow:result.shadow,different:result.different}))
    assert.equal(result.formula,'4.0.1-control')
    assert.ok(result.candidatesBefore>result.starts)
    assert.ok(result.reliableBefore>0 && result.reliableBefore<=result.candidatesBefore)
    if(process.argv.includes('--flow-401-shadow')) {
      assert.ok(result.shadow>=12)
      assert.equal(result.shadow,result.decisions)
      assert.ok(result.different>0)
    } else assert.equal(result.shadow,0)
    assert.doesNotMatch(JSON.stringify(report()),/eval\d|yt:|https:|Artist /)
  })
}

test.after(async()=>{flow.flushFlowStores(); await flushJsonWrites()})
