import type { FlowSettings } from '../../shared/flowSettings'
import type { measures, Variant } from './activity'

export interface Trial {
  id:string
  variant:Variant
  starts:number
  first?:number
  overall?:number
  mood:FlowSettings['mood']
  age:FlowSettings['freshness']
  hour:number
  context?:string
  changed?:boolean
  measures?:ReturnType<typeof measures>
}

export function paired(trials:Trial[], at:number) {
  const x = trials[at]
  const y = trials[at%2 ? at-1 : at+1]
  return Boolean(x?.overall && y?.overall && x.first && y.first && x.variant!==y.variant &&
    x.context && x.context===y.context && !x.changed && !y.changed &&
    x.starts>=10 && y.starts>=10 && x.starts<=15 && y.starts<=15)
}

export function comparison401(trials:Trial[]) {
  const pairs: {a:Trial;b:Trial}[]=[]
  for(let i=0;i+1<trials.length;i+=2) {
    if (!paired(trials,i)) continue
    const [x,y]=[trials[i],trials[i+1]]
    pairs.push(x.variant==='A'?{a:x,b:y}:{a:y,b:x})
  }
  const delta=(key:'first'|'overall')=>pairs.length ?
    pairs.reduce((sum,{a,b})=>sum+b[key]!-a[key]!,0)/pairs.length : undefined
  return {control:'4.0.1',pairs:pairs.length,excluded:Math.floor(trials.length/2)-pairs.length,
    delta:{first:delta('first'),overall:delta('overall')}}
}
