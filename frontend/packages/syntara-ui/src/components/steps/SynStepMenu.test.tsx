import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import type { StepMenuAction } from '../../routes/workflows/canvas/nodes/hooks/useStepMenuActions'

import { SynStepMenu } from './SynStepMenu'

describe('SynStepMenu', () => {
  const createMenuAction = (overrides: Partial<StepMenuAction> = {}): StepMenuAction => ({
    id: 'test-action',
    label: 'Test Action',
    onClick: vi.fn(),
    ...overrides,
  })

  describe('rendering', () => {
    it('returns null when menuActions is empty', () => {
      const { container } = render(<SynStepMenu menuActions={[]} />)
      expect(container).toBeEmptyDOMElement()
    })

    it('renders menu toggle button when actions provided', () => {
      const actions = [createMenuAction()]
      render(<SynStepMenu menuActions={actions} />)

      expect(screen.getByRole('button', { name: /step actions menu/i })).toBeInTheDocument()
    })

    it('applies custom className', () => {
      const actions = [createMenuAction()]
      render(<SynStepMenu menuActions={actions} className="custom-menu-class" />)

      const wrapper = screen.getByTestId('step-menu-wrapper')
      expect(wrapper).toHaveClass('custom-menu-class')
    })

    it('applies custom style', () => {
      const actions = [createMenuAction()]
      render(<SynStepMenu menuActions={actions} style={{ marginTop: '10px' }} />)

      const wrapper = screen.getByTestId('step-menu-wrapper')
      expect(wrapper).toHaveStyle({ marginTop: '10px' })
    })

    it('has nodrag nopan classes', () => {
      const actions = [createMenuAction()]
      render(<SynStepMenu menuActions={actions} />)

      const wrapper = screen.getByTestId('step-menu-wrapper')
      expect(wrapper).toHaveClass('nodrag')
      expect(wrapper).toHaveClass('nopan')
    })
  })

  describe('menu toggle behavior', () => {
    it('opens dropdown when toggle is clicked', async () => {
      const user = userEvent.setup()
      const actions = [createMenuAction({ label: 'Delete' })]
      render(<SynStepMenu menuActions={actions} />)

      const toggle = screen.getByRole('button', { name: /step actions menu/i })
      await user.click(toggle)

      await waitFor(() => {
        expect(screen.getByRole('menuitem', { name: 'Delete' })).toBeInTheDocument()
      })
    })

    it('closes dropdown when clicking outside', async () => {
      const user = userEvent.setup()
      const actions = [createMenuAction({ label: 'Delete' })]
      render(
        <div>
          <SynStepMenu menuActions={actions} />
          <button data-testid="outside">Outside</button>
        </div>
      )

      // Open menu
      const toggle = screen.getByRole('button', { name: /step actions menu/i })
      await user.click(toggle)

      await waitFor(() => {
        expect(screen.getByRole('menuitem', { name: 'Delete' })).toBeInTheDocument()
      })

      // Click outside
      await user.click(screen.getByTestId('outside'))

      await waitFor(() => {
        expect(screen.queryByRole('menuitem', { name: 'Delete' })).not.toBeInTheDocument()
      })
    })
  })

  describe('menu items', () => {
    it('renders all menu items', async () => {
      const user = userEvent.setup()
      const actions = [
        createMenuAction({ id: '1', label: 'Edit' }),
        createMenuAction({ id: '2', label: 'Duplicate' }),
        createMenuAction({ id: '3', label: 'Delete' }),
      ]
      render(<SynStepMenu menuActions={actions} />)

      await user.click(screen.getByRole('button', { name: /step actions menu/i }))

      await waitFor(() => {
        expect(screen.getByRole('menuitem', { name: 'Edit' })).toBeInTheDocument()
        expect(screen.getByRole('menuitem', { name: 'Duplicate' })).toBeInTheDocument()
        expect(screen.getByRole('menuitem', { name: 'Delete' })).toBeInTheDocument()
      })
    })

    it('calls onClick when menu item is clicked', async () => {
      const user = userEvent.setup()
      const onClickHandler = vi.fn()
      const actions = [createMenuAction({ label: 'Delete', onClick: onClickHandler })]
      render(<SynStepMenu menuActions={actions} />)

      await user.click(screen.getByRole('button', { name: /step actions menu/i }))

      await waitFor(() => {
        expect(screen.getByRole('menuitem', { name: 'Delete' })).toBeInTheDocument()
      })

      await user.click(screen.getByRole('menuitem', { name: 'Delete' }))

      expect(onClickHandler).toHaveBeenCalledTimes(1)
    })

    it('closes menu after clicking menu item', async () => {
      const user = userEvent.setup()
      const actions = [createMenuAction({ label: 'Delete' })]
      render(<SynStepMenu menuActions={actions} />)

      await user.click(screen.getByRole('button', { name: /step actions menu/i }))

      await waitFor(() => {
        expect(screen.getByRole('menuitem', { name: 'Delete' })).toBeInTheDocument()
      })

      await user.click(screen.getByRole('menuitem', { name: 'Delete' }))

      await waitFor(() => {
        expect(screen.queryByRole('menuitem', { name: 'Delete' })).not.toBeInTheDocument()
      })
    })

    it('renders danger variant menu item', async () => {
      const user = userEvent.setup()
      const actions = [createMenuAction({ label: 'Delete', variant: 'danger' })]
      render(<SynStepMenu menuActions={actions} />)

      await user.click(screen.getByRole('button', { name: /step actions menu/i }))

      // PF6 wraps menuitems in <li role="none">, which is invisible to ARIA queries.
      // innerHTML is the only way to assert danger styling without banned DOM traversal.
      // TODO: revisit if PF6 exposes a semantic hook for menuitem danger state in future.
      await waitFor(() => {
        expect(screen.getByRole('menu').innerHTML).toContain('pf-m-danger')
      })
    })

    it('renders icon in menu item', async () => {
      const user = userEvent.setup()
      const icon = <svg data-testid="action-icon" />
      const actions = [createMenuAction({ label: 'Edit', icon })]
      render(<SynStepMenu menuActions={actions} />)

      await user.click(screen.getByRole('button', { name: /step actions menu/i }))

      await waitFor(() => {
        expect(screen.getByTestId('action-icon')).toBeInTheDocument()
      })
    })

    it('renders separator between items', async () => {
      const user = userEvent.setup()
      const actions: StepMenuAction[] = [
        createMenuAction({ id: '1', label: 'Edit' }),
        { id: 'sep', label: '', onClick: vi.fn(), separator: true },
        createMenuAction({ id: '2', label: 'Delete', variant: 'danger' }),
      ]
      render(<SynStepMenu menuActions={actions} />)

      await user.click(screen.getByRole('button', { name: /step actions menu/i }))

      await waitFor(() => {
        expect(screen.getByRole('separator')).toBeInTheDocument()
      })
    })
  })

  describe('event propagation', () => {
    it('stops click propagation from a menu item so the parent node is not activated', async () => {
      const user = userEvent.setup()
      const parentClickHandler = vi.fn()
      const itemClickHandler = vi.fn()
      const actions = [createMenuAction({ label: 'Delete', onClick: itemClickHandler })]

      render(
        <div
          role="button"
          aria-label="Step node"
          tabIndex={0}
          onClick={parentClickHandler}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              parentClickHandler()
            }
          }}
        >
          <SynStepMenu menuActions={actions} />
        </div>
      )

      await user.click(screen.getByRole('button', { name: /step actions menu/i }))
      await user.click(await screen.findByRole('menuitem', { name: 'Delete' }))

      expect(itemClickHandler).toHaveBeenCalledTimes(1)
      expect(parentClickHandler).not.toHaveBeenCalled()
    })

    it('stops mousedown propagation from a menu item', async () => {
      const user = userEvent.setup()
      const parentMouseDownHandler = vi.fn()
      const actions = [createMenuAction({ label: 'Delete' })]

      render(
        <div role="button" aria-label="Step node" tabIndex={0} onMouseDown={parentMouseDownHandler}>
          <SynStepMenu menuActions={actions} />
        </div>
      )

      await user.click(screen.getByRole('button', { name: /step actions menu/i }))
      await user.click(await screen.findByRole('menuitem', { name: 'Delete' }))

      expect(parentMouseDownHandler).not.toHaveBeenCalled()
    })

    it('stops click propagation', async () => {
      const user = userEvent.setup()
      const parentClickHandler = vi.fn()
      const actions = [createMenuAction()]

      render(
        // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- wrapper div observes event propagation, not an interactive control
        <div onClick={parentClickHandler}>
          <SynStepMenu menuActions={actions} />
        </div>
      )

      await user.click(screen.getByRole('button', { name: /step actions menu/i }))

      expect(parentClickHandler).not.toHaveBeenCalled()
    })

    it('stops mousedown propagation', async () => {
      const user = userEvent.setup()
      const parentMouseDownHandler = vi.fn()
      const actions = [createMenuAction()]

      render(
        // eslint-disable-next-line jsx-a11y/no-static-element-interactions -- wrapper div observes event propagation, not an interactive control
        <div onMouseDown={parentMouseDownHandler}>
          <SynStepMenu menuActions={actions} />
        </div>
      )

      await user.click(screen.getByRole('button', { name: /step actions menu/i }))

      expect(parentMouseDownHandler).not.toHaveBeenCalled()
    })

    it('stops Enter key propagation on MenuToggle', async () => {
      const user = userEvent.setup()
      const parentKeyDownHandler = vi.fn()
      const actions = [createMenuAction()]

      render(
        // eslint-disable-next-line jsx-a11y/no-static-element-interactions -- wrapper div observes event propagation, not an interactive control
        <div onKeyDown={parentKeyDownHandler}>
          <SynStepMenu menuActions={actions} />
        </div>
      )

      screen.getByRole('button', { name: /step actions menu/i }).focus()
      await user.keyboard('{Enter}')

      expect(parentKeyDownHandler).not.toHaveBeenCalledWith(expect.objectContaining({ key: 'Enter' }))
    })

    it('stops Space key propagation on MenuToggle', async () => {
      const user = userEvent.setup()
      const parentKeyDownHandler = vi.fn()
      const actions = [createMenuAction()]

      render(
        // eslint-disable-next-line jsx-a11y/no-static-element-interactions -- wrapper div observes event propagation, not an interactive control
        <div onKeyDown={parentKeyDownHandler}>
          <SynStepMenu menuActions={actions} />
        </div>
      )

      screen.getByRole('button', { name: /step actions menu/i }).focus()
      await user.keyboard(' ')

      expect(parentKeyDownHandler).not.toHaveBeenCalledWith(expect.objectContaining({ key: ' ' }))
    })

    it('does not stop propagation for other keys on MenuToggle', async () => {
      const user = userEvent.setup()
      const parentKeyDownHandler = vi.fn()
      const actions = [createMenuAction()]

      render(
        // eslint-disable-next-line jsx-a11y/no-static-element-interactions -- wrapper div observes event propagation, not an interactive control
        <div onKeyDown={parentKeyDownHandler}>
          <SynStepMenu menuActions={actions} />
        </div>
      )

      screen.getByRole('button', { name: /step actions menu/i }).focus()
      await user.keyboard('{Escape}')

      expect(parentKeyDownHandler).toHaveBeenCalledWith(expect.objectContaining({ key: 'Escape' }))
    })
  })

  describe('accessibility', () => {
    it('wrapper has no interactive role — interactivity is on the inner MenuToggle button', () => {
      const actions = [createMenuAction()]
      render(<SynStepMenu menuActions={actions} />)

      const wrapper = screen.getByTestId('step-menu-wrapper')
      expect(wrapper).not.toHaveAttribute('role')
      expect(wrapper).not.toHaveAttribute('tabIndex')
    })

    it('menu toggle has aria-label', () => {
      const actions = [createMenuAction()]
      render(<SynStepMenu menuActions={actions} />)

      expect(screen.getByRole('button', { name: /step actions menu/i })).toBeInTheDocument()
    })
  })
})
