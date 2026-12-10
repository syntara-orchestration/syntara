import type { useNavigate } from '@tanstack/react-router'
import { act, renderHook, waitFor } from '@testing-library/react'

import { useRetryFromFailurePanel } from './useRetryFromFailurePanel'

describe('useRetryFromFailurePanel', () => {
  it('opens the panel and restores focus to its trigger on close', async () => {
    const navigate = vi.fn() as unknown as ReturnType<typeof useNavigate>
    const closeOtherPanels = vi.fn()
    const trigger = document.createElement('button')
    document.body.append(trigger)
    const { result } = renderHook(() =>
      useRetryFromFailurePanel({
        navigate,
        executionId: 'exec-123',
        historyCardOpen: false,
        closeOtherPanels,
      })
    )

    act(() => result.current.open(trigger))

    expect(result.current.isOpen).toBe(true)
    expect(closeOtherPanels).toHaveBeenCalledOnce()
    const otherControl = document.createElement('button')
    document.body.append(otherControl)
    otherControl.focus()

    act(() => result.current.close())

    expect(result.current.isOpen).toBe(false)
    await waitFor(() => expect(trigger).toHaveFocus())
    trigger.remove()
    otherControl.remove()
  })

  it('opens the panel without a trigger element', () => {
    const navigate = vi.fn() as unknown as ReturnType<typeof useNavigate>
    const closeOtherPanels = vi.fn()
    const { result } = renderHook(() =>
      useRetryFromFailurePanel({
        navigate,
        executionId: 'exec-123',
        historyCardOpen: false,
        closeOtherPanels,
      })
    )

    act(() => result.current.open(null))

    expect(result.current.isOpen).toBe(true)
    expect(closeOtherPanels).toHaveBeenCalledOnce()

    act(() => result.current.close())

    expect(result.current.isOpen).toBe(false)
  })

  it('restores focus to the retry button fallback when opened without a trigger', async () => {
    const navigate = vi.fn() as unknown as ReturnType<typeof useNavigate>
    const closeOtherPanels = vi.fn()
    const fallback = document.createElement('button')
    fallback.setAttribute('data-testid', 'retry-from-failure-button')
    document.body.append(fallback)
    const { result } = renderHook(() =>
      useRetryFromFailurePanel({
        navigate,
        executionId: 'exec-123',
        historyCardOpen: false,
        closeOtherPanels,
      })
    )

    act(() => result.current.open(null))
    act(() => result.current.close())

    expect(result.current.isOpen).toBe(false)
    await waitFor(() => expect(fallback).toHaveFocus())
    fallback.remove()
  })

  it('restores focus to the fallback when the trigger is detached before close', async () => {
    const navigate = vi.fn() as unknown as ReturnType<typeof useNavigate>
    const closeOtherPanels = vi.fn()
    const trigger = document.createElement('button')
    const fallback = document.createElement('button')
    fallback.setAttribute('data-testid', 'retry-from-failure-button')
    document.body.append(trigger, fallback)
    const { result } = renderHook(() =>
      useRetryFromFailurePanel({
        navigate,
        executionId: 'exec-123',
        historyCardOpen: false,
        closeOtherPanels,
      })
    )

    act(() => result.current.open(trigger))
    trigger.remove()
    act(() => result.current.close())

    expect(result.current.isOpen).toBe(false)
    await waitFor(() => expect(fallback).toHaveFocus())
    fallback.remove()
  })

  it('closes the history panel before opening retry review', () => {
    const navigate = vi.fn() as unknown as ReturnType<typeof useNavigate>
    const { result } = renderHook(() =>
      useRetryFromFailurePanel({
        navigate,
        executionId: 'exec-123',
        historyCardOpen: true,
        closeOtherPanels: vi.fn(),
      })
    )

    act(() => result.current.open(document.createElement('button')))

    expect(navigate).toHaveBeenCalledWith({
      to: '/executions/$executionId',
      params: { executionId: 'exec-123' },
      search: expect.any(Function) as unknown,
    })
    expect(result.current.isOpen).toBe(true)
  })

  it('closes without restoring focus when another panel replaces it', () => {
    const navigate = vi.fn() as unknown as ReturnType<typeof useNavigate>
    const trigger = document.createElement('button')
    const otherControl = document.createElement('button')
    document.body.append(trigger, otherControl)
    const { result } = renderHook(() =>
      useRetryFromFailurePanel({
        navigate,
        executionId: 'exec-123',
        historyCardOpen: false,
        closeOtherPanels: vi.fn(),
      })
    )

    act(() => result.current.open(trigger))
    otherControl.focus()
    act(() => result.current.closeWithoutFocus())

    expect(result.current.isOpen).toBe(false)
    expect(otherControl).toHaveFocus()
    trigger.remove()
    otherControl.remove()
  })
})
