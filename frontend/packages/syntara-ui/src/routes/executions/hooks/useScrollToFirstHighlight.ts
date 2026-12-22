import { useCallback, type RefCallback } from 'react'

export function useScrollToFirstHighlight(searchTerm: string): RefCallback<HTMLDivElement> {
  return useCallback(
    (container) => {
      if (!container) return

      let hasScrolled = false
      let isScrollScheduled = false
      const scrollToFirstMark = () => {
        const firstMark = container.querySelector('mark:not([role="presentation"])')
        if (firstMark && typeof firstMark.scrollIntoView === 'function') {
          firstMark.scrollIntoView({ behavior: 'smooth', block: 'center' })
          hasScrolled = true
        }
      }
      const scheduleScroll = () => {
        if (!searchTerm || hasScrolled || isScrollScheduled) return
        isScrollScheduled = true
        requestAnimationFrame(() => {
          isScrollScheduled = false
          scrollToFirstMark()
        })
      }
      const observer = new MutationObserver(scheduleScroll)

      observer.observe(container, { childList: true, characterData: true, subtree: true })
      scheduleScroll()

      return () => observer.disconnect()
    },
    [searchTerm]
  )
}
