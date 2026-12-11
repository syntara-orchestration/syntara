import { act, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useScrollToFirstHighlight } from './useScrollToFirstHighlight'

type SearchMark = Readonly<{ text: string; isPresentation?: boolean }>

type HookHarnessProps = Readonly<{
  searchTerm: string
  marks: ReadonlyArray<SearchMark>
}>

class TestMutationObserver implements MutationObserver {
  static instances: TestMutationObserver[] = []

  readonly observe = vi.fn<(target: Node, options?: MutationObserverInit) => void>()
  readonly disconnect = vi.fn()
  readonly takeRecords = vi.fn<() => MutationRecord[]>(() => [])
  private readonly callback: MutationCallback

  constructor(callback: MutationCallback) {
    this.callback = callback
    TestMutationObserver.instances.push(this)
  }

  trigger(): void {
    this.callback([], this)
  }
}

function HookHarness({ searchTerm, marks }: HookHarnessProps) {
  const containerRef = useScrollToFirstHighlight(searchTerm)

  return (
    <div data-testid="search-container" ref={containerRef}>
      {marks.map(({ text, isPresentation }) => (
        <mark key={text} role={isPresentation ? 'presentation' : undefined}>
          {text}
        </mark>
      ))}
    </div>
  )
}

const scheduledFrames: FrameRequestCallback[] = []
const requestAnimationFrameMock = vi.fn((callback: FrameRequestCallback) => {
  scheduledFrames.push(callback)
  return scheduledFrames.length
})

describe('useScrollToFirstHighlight', () => {
  beforeEach(() => {
    scheduledFrames.length = 0
    TestMutationObserver.instances = []
    requestAnimationFrameMock.mockClear()
    vi.stubGlobal('MutationObserver', TestMutationObserver)
    vi.stubGlobal('requestAnimationFrame', requestAnimationFrameMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('observes changes and scrolls to the first non-presentation mark on the next frame', () => {
    const { rerender, unmount } = render(<HookHarness searchTerm="host" marks={[]} />)
    const container = screen.getByTestId('search-container')
    const observer = TestMutationObserver.instances[0]

    expect(observer.observe).toHaveBeenCalledWith(container, {
      childList: true,
      characterData: true,
      subtree: true,
    })
    expect(requestAnimationFrameMock).toHaveBeenCalledOnce()

    act(() => scheduledFrames.shift()?.(0))

    const marks = [
      { text: 'syntax token', isPresentation: true },
      { text: 'first match' },
      { text: 'second match' },
    ] as const
    rerender(<HookHarness searchTerm="host" marks={marks} />)

    const syntaxToken = screen.getByText('syntax token')
    const firstMatch = screen.getByText('first match')
    const secondMatch = screen.getByText('second match')
    const syntaxTokenScroll = vi.fn()
    const firstMatchScroll = vi.fn()
    const secondMatchScroll = vi.fn()
    Object.defineProperty(syntaxToken, 'scrollIntoView', { value: syntaxTokenScroll })
    Object.defineProperty(firstMatch, 'scrollIntoView', { value: firstMatchScroll })
    Object.defineProperty(secondMatch, 'scrollIntoView', { value: secondMatchScroll })

    act(() => observer.trigger())

    expect(requestAnimationFrameMock).toHaveBeenCalledTimes(2)
    act(() => scheduledFrames.shift()?.(0))

    expect(firstMatchScroll).toHaveBeenCalledWith({ behavior: 'smooth', block: 'center' })
    expect(syntaxTokenScroll).not.toHaveBeenCalled()
    expect(secondMatchScroll).not.toHaveBeenCalled()

    act(() => observer.trigger())

    expect(requestAnimationFrameMock).toHaveBeenCalledTimes(2)

    unmount()

    expect(observer.disconnect).toHaveBeenCalledOnce()
  })

  it('does not schedule scrolling when the search term is empty', () => {
    const marks = [{ text: 'match' }] as const
    const { unmount } = render(<HookHarness searchTerm="" marks={marks} />)
    const observer = TestMutationObserver.instances[0]
    const match = screen.getByText('match')
    const scrollIntoView = vi.fn()
    Object.defineProperty(match, 'scrollIntoView', { value: scrollIntoView })

    expect(requestAnimationFrameMock).not.toHaveBeenCalled()

    act(() => observer.trigger())

    expect(requestAnimationFrameMock).not.toHaveBeenCalled()
    expect(scrollIntoView).not.toHaveBeenCalled()

    unmount()

    expect(observer.disconnect).toHaveBeenCalledOnce()
  })
})
