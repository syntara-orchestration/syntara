import { act, renderHook } from '@testing-library/react'
import type { KeyboardEvent } from 'react'
import { describe, expect, it, vi } from 'vitest'

import type { ProjectRead } from '../routes/access/types'

import {
  getNextProjectMenuOptionId,
  listProjectMenuOptions,
  projectMenuOptionId,
  useProjectMenuKeyboard,
} from './useProjectMenuKeyboard'
import { ALL_PROJECTS_VALUE, CREATE_PROJECT_VALUE, VIEW_MORE_VALUE } from './useProjectSelector.constants'

const alpha = { id: 'proj-1', name: 'Alpha' } as ProjectRead
const beta = { id: 'proj-2', name: 'Beta' } as ProjectRead

const baseArgs = {
  idPrefix: 'p',
  requireProject: false,
  noResults: false,
  favoriteProjectsOrdered: [] as ProjectRead[],
  projects: [alpha, beta],
  hasMore: false,
  isLoadingMore: false,
}

describe('listProjectMenuOptions', () => {
  it('lists the options in menu order: all projects, favorites, projects, view more, create project', () => {
    const options = listProjectMenuOptions({ ...baseArgs, favoriteProjectsOrdered: [beta], hasMore: true })
    expect(options.map((o) => o.value)).toEqual([
      ALL_PROJECTS_VALUE,
      'proj-2',
      'proj-1',
      'proj-2',
      VIEW_MORE_VALUE,
      CREATE_PROJECT_VALUE,
    ])
    // A favorite listed twice gets a different id in each group.
    expect(options[1]?.id).toBe(projectMenuOptionId('p', 'fav', 'proj-2'))
    expect(options[3]?.id).toBe(projectMenuOptionId('p', 'proj', 'proj-2'))
  })

  it('leaves out All projects when a project is required', () => {
    const options = listProjectMenuOptions({ ...baseArgs, requireProject: true })
    expect(options.map((o) => o.value)).toEqual(['proj-1', 'proj-2', CREATE_PROJECT_VALUE])
  })

  it('leaves out View more while the next page loads', () => {
    const options = listProjectMenuOptions({ ...baseArgs, hasMore: true, isLoadingMore: true })
    expect(options.map((o) => o.value)).not.toContain(VIEW_MORE_VALUE)
  })

  it('keeps only Create project and All projects when the filter matches nothing', () => {
    const options = listProjectMenuOptions({ ...baseArgs, noResults: true, hasMore: true })
    expect(options.map((o) => o.value)).toEqual([ALL_PROJECTS_VALUE, CREATE_PROJECT_VALUE])
  })
})

describe('getNextProjectMenuOptionId', () => {
  const options = [
    { id: 'a', value: 'a' },
    { id: 'b', value: 'b' },
    { id: 'c', value: 'c' },
  ]

  it('starts at the first option going down and the last going up', () => {
    expect(getNextProjectMenuOptionId(options, null, 'next')).toBe('a')
    expect(getNextProjectMenuOptionId(options, null, 'previous')).toBe('c')
  })

  it('moves one option at a time and wraps around', () => {
    expect(getNextProjectMenuOptionId(options, 'a', 'next')).toBe('b')
    expect(getNextProjectMenuOptionId(options, 'c', 'next')).toBe('a')
    expect(getNextProjectMenuOptionId(options, 'a', 'previous')).toBe('c')
  })

  it('restarts when the highlighted option is no longer listed', () => {
    expect(getNextProjectMenuOptionId(options, 'gone', 'next')).toBe('a')
  })

  it('returns null when there is nothing to highlight', () => {
    expect(getNextProjectMenuOptionId([], null, 'next')).toBeNull()
  })
})

describe('useProjectMenuKeyboard', () => {
  function keyEvent(key: string) {
    return { key, preventDefault: vi.fn() } as unknown as KeyboardEvent<HTMLElement>
  }

  function setup(overrides: { isOpen?: boolean; isDisabled?: boolean; hasMore?: boolean } = {}) {
    const callbacks = { onOpen: vi.fn(), onSelect: vi.fn(), onLoadMore: vi.fn() }
    const { result } = renderHook(() =>
      useProjectMenuKeyboard({
        ...baseArgs,
        requireProject: true,
        isOpen: overrides.isOpen ?? true,
        isDisabled: overrides.isDisabled,
        hasMore: overrides.hasMore ?? false,
        ...callbacks,
      })
    )
    return { result, ...callbacks }
  }

  it('highlights the next option on Arrow Down and selects it on Enter', () => {
    const { result, onSelect } = setup()
    act(() => result.current.handleKeyDown(keyEvent('ArrowDown')))
    expect(result.current.activeOptionId).toBe(
      projectMenuOptionId(result.current.optionFocus.idPrefix, 'proj', 'proj-1')
    )

    act(() => result.current.handleKeyDown(keyEvent('Enter')))
    expect(onSelect).toHaveBeenCalledWith('proj-1')
    expect(result.current.activeOptionId).toBeUndefined()
  })

  it('opens a closed menu on Arrow Down or Enter', () => {
    const { result, onOpen, onSelect } = setup({ isOpen: false })
    act(() => result.current.handleKeyDown(keyEvent('Enter')))
    act(() => result.current.handleKeyDown(keyEvent('ArrowDown')))
    expect(onOpen).toHaveBeenCalledTimes(2)
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('loads more instead of selecting when View more is highlighted', () => {
    const { result, onLoadMore, onSelect } = setup({ hasMore: true })
    act(() => result.current.handleKeyDown(keyEvent('ArrowUp')))
    act(() => result.current.handleKeyDown(keyEvent('ArrowUp')))
    act(() => result.current.handleKeyDown(keyEvent('Enter')))
    expect(onLoadMore).toHaveBeenCalledTimes(1)
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('does nothing on Enter when no option is highlighted', () => {
    const { result, onSelect, onOpen } = setup()
    act(() => result.current.handleKeyDown(keyEvent('Enter')))
    expect(onSelect).not.toHaveBeenCalled()
    expect(onOpen).not.toHaveBeenCalled()
  })

  it('ignores keys while disabled', () => {
    const { result, onOpen } = setup({ isOpen: false, isDisabled: true })
    const preventDefault = vi.fn()
    act(() =>
      result.current.handleKeyDown({ key: 'ArrowDown', preventDefault } as unknown as KeyboardEvent<HTMLElement>)
    )
    expect(onOpen).not.toHaveBeenCalled()
    expect(preventDefault).not.toHaveBeenCalled()
  })

  it('wires the combobox to two listbox ids', () => {
    const { result } = setup()
    expect(result.current.listboxId).not.toBe(result.current.actionsListboxId)
  })
})
