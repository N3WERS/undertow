import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { comparison401, type Trial } from './pilot.ts'

function run(mode:string) {
  const script = (name:string)=>fileURLToPath(new URL('../../../scripts/'+name+'.ts',import.meta.url))
  const output=execFileSync(process.execPath,['--experimental-strip-types',script('run-tests'),
    script('flow-401-evaluation'),'--flow-401-'+mode],{encoding:'utf8',timeout:60000})
  return output.match(/replay=(\{.*\})/)?.[1]
}
test('Flow 4.0.1 / shadow ranking leaves the active control queue, history and sample count unchanged',()=>{
  const baseline=run('control')
  assert.ok(baseline)
  assert.deepEqual(JSON.parse(run('shadow')!),JSON.parse(baseline))
})
test('Flow 4.0.1 / ten synthetic pairs do not reveal the first variant before both ratings',()=>{
  run('pilot')
})
test('Flow 4.0.1 / paired ratings exclude mismatched settings, length or missing votes',()=>{
  const a:Trial={id:'a',variant:'A',starts:15,first:2,overall:4,mood:'any',age:'any',hour:18,context:'one'}
  const b:Trial={...a,id:'b',variant:'B',starts:10,first:3,overall:3}
  const result=comparison401([b,a,a,{...b,changed:true},b,{...a,context:'two'},a,{...b,starts:16},b,{...a,first:undefined}])
  assert.equal(result.pairs,1)
  assert.equal(result.excluded,4)
  assert.deepEqual(result.delta,{first:1,overall:-1})
})
