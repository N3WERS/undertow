import type { KeyboardEvent } from 'react'

export function tabKeys(e:KeyboardEvent<HTMLElement>){
  if(e.altKey||e.ctrlKey||!['ArrowLeft','ArrowRight','Home','End'].includes(e.key))return
  const tabs=Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'))
  const from=tabs.indexOf(e.target as HTMLButtonElement)
  if(from<0)return
  e.preventDefault()
  const to=e.key==='Home'?0:e.key==='End'?tabs.length-1:(from+(e.key==='ArrowRight'?1:-1)+tabs.length)%tabs.length
  tabs[to].focus()
  tabs[to].click()
}
