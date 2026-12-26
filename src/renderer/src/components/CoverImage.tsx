import { useState } from 'react'
import { proceduralCover } from '../art'

interface Props {
  src?: string | null
  seed: string
  alt?: string
  className?: string
  loading?: 'lazy' | 'eager'
  variant?: number
}

/** Обложка с безопасным детерминированным fallback при отсутствии или битом URL. */
export default function CoverImage({ src, seed, alt = '', className, loading = 'lazy', variant }: Props) {
  const [failedUrl, setFailedUrl] = useState<string>()
  const failed = !!src && failedUrl === src
  const url = src && !failed ? src : proceduralCover(seed || 'undertow', variant)
  return (
    <img
      className={className}
      src={url}
      alt={alt}
      loading={loading}
      decoding="async"
      draggable={false}
      data-fallback={failed ? 'error' : !src ? 'missing' : undefined}
      onError={() => {
        if (!failed && src) setFailedUrl(src)
      }}
    />
  )
}
