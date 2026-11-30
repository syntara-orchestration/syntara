import { useCallback, type RefCallback } from 'react'

export function useScrollToFirstHighlight(searchTerm: string): RefCallback<HTMLDivElement> {
  return useCallback(
    (container) => {
      if (!container) return

      const scrollToFirstMark = () => {
        const firstMark = container.querySelector('mark:not([role="presentation"])')
        if (firstMark && typeof firstMark.scrollIntoView === 'function') {
          firstMark.scrollIntoView({ behavior: 'smooth', block: 'center' })
        }
      }
      const observer = new MutationObserver(() => {
        if (searchTerm) requestAnimationFrame(scrollToFirstMark)
      })

      observer.observe(container, { childList: true, characterData: true, subtree: true })
      if (searchTerm) requestAnimationFrame(scrollToFirstMark)

      return () => observer.disconnect()
    },
    [searchTerm]
  )
}
