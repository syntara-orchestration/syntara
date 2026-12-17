import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { axe } from 'vitest-axe'

import { ExpandableCodeEditor } from './ExpandableCodeEditor'

const { mockBeforeMountCallbacks, mockSetupMonacoShiki } = vi.hoisted(() => ({
  mockBeforeMountCallbacks: [] as Array<(monaco: { editor: { setTheme: (theme: string) => void } }) => void>,
  mockSetupMonacoShiki: vi.fn<(monaco: unknown, themeName: string) => Promise<void>>(),
}))

// Mock theme hook
vi.mock('../../../providers/theme/useColorScheme', () => ({
  useColorScheme: vi.fn(() => ({
    colorScheme: 'dark',
    setColorScheme: vi.fn(),
  })),
}))

vi.mock('../../../components/details/shiki-service-loader', () => ({
  loadShikiService: () => Promise.resolve({ setupMonacoShiki: mockSetupMonacoShiki }),
}))

// Mock Monaco editor since it doesn't work well in test environment
vi.mock('@patternfly/react-code-editor', () => ({
  CodeEditor: ({
    code,
    onCodeChange,
    customControls,
    editorProps,
    options,
    isReadOnly,
    'aria-label': ariaLabel,
  }: {
    code: string
    onCodeChange: (code: string) => void
    customControls?: React.ReactNode
    editorProps?: {
      theme?: string
      beforeMount?: (monaco: { editor: { setTheme: (theme: string) => void } }) => void
    }
    options?: { ariaRequired?: boolean; domReadOnly?: boolean; bracketPairColorization?: { enabled?: boolean } }
    isReadOnly?: boolean
    'aria-label'?: string
  }) => {
    if (editorProps?.beforeMount) mockBeforeMountCallbacks.push(editorProps.beforeMount)

    return (
      <div
        data-testid="code-editor"
        aria-label={ariaLabel}
        data-theme={editorProps?.theme}
        data-bracket-pair-colorization={options?.bracketPairColorization?.enabled ? 'enabled' : 'disabled'}
      >
        <textarea
          data-testid="code-textarea"
          value={code}
          onChange={(e) => onCodeChange(e.target.value)}
          aria-label={ariaLabel}
          aria-required={options?.ariaRequired}
          readOnly={isReadOnly && options?.domReadOnly}
        />
        {customControls}
      </div>
    )
  },
  CodeEditorControl: ({
    icon,
    onClick,
    'aria-label': ariaLabel,
  }: {
    icon: React.ReactNode
    onClick: () => void
    'aria-label'?: string
  }) => (
    <button data-testid="expand-button" onClick={onClick} aria-label={ariaLabel}>
      {icon}
    </button>
  ),
  Language: {
    plaintext: 'plaintext',
    python: 'python',
    bash: 'bash',
    json: 'json',
    javascript: 'javascript',
  },
}))

describe('ExpandableCodeEditor', () => {
  const defaultProps = {
    code: 'console.log("hello")',
    onCodeChange: vi.fn(),
  }

  beforeEach(() => {
    mockBeforeMountCallbacks.length = 0
    mockSetupMonacoShiki.mockReset().mockResolvedValue(undefined)
  })

  it('renders the code editor with code', () => {
    render(<ExpandableCodeEditor {...defaultProps} />)

    expect(screen.getByTestId('code-editor')).toBeInTheDocument()
    expect(screen.getByTestId('code-textarea')).toHaveValue('console.log("hello")')
  })

  it('uses the matching Shiki theme and enables JSON bracket colorization in both editors', async () => {
    const user = userEvent.setup()
    render(<ExpandableCodeEditor {...defaultProps} language="json" />)

    expect(screen.getByTestId('code-editor')).toHaveAttribute('data-theme', 'pf-v6-theme-dark')
    const beforeMount = mockBeforeMountCallbacks[0]
    expect(beforeMount).toBeDefined()

    act(() => {
      beforeMount?.({ editor: { setTheme: vi.fn() } })
    })
    await waitFor(() => {
      expect(screen.getByTestId('code-editor')).toHaveAttribute('data-theme', 'github-dark-high-contrast')
    })
    expect(mockSetupMonacoShiki).toHaveBeenCalledWith(expect.anything(), 'github-dark-high-contrast')

    const expectConfiguredEditors = () => {
      for (const editor of screen.getAllByTestId('code-editor')) {
        expect(editor).toHaveAttribute('data-theme', 'github-dark-high-contrast')
        expect(editor).toHaveAttribute('data-bracket-pair-colorization', 'enabled')
      }
    }

    expectConfiguredEditors()

    await user.click(screen.getByTestId('expand-button'))

    expectConfiguredEditors()
  })

  it('renders the expand button', () => {
    render(<ExpandableCodeEditor {...defaultProps} />)

    expect(screen.getByTestId('expand-button')).toBeInTheDocument()
    expect(screen.getByLabelText('Open in new window')).toBeInTheDocument()
  })

  it('opens modal when expand button is clicked', async () => {
    const user = userEvent.setup()
    render(<ExpandableCodeEditor {...defaultProps} modalTitle="Test Modal" />)

    // Modal should not be visible initially
    expect(screen.queryByText('Test Modal')).not.toBeInTheDocument()

    // Click expand button
    await user.click(screen.getByTestId('expand-button'))

    // Modal should now be visible
    expect(screen.getByText('Test Modal')).toBeInTheDocument()
  })

  it('preserves required and read-only semantics in inline and expanded editors', async () => {
    const user = userEvent.setup()
    render(
      <ExpandableCodeEditor
        code='{"ok":true}'
        onCodeChange={vi.fn()}
        language="json"
        ariaLabel="JSON payload"
        modalTitle="Edit JSON payload"
        isRequired
        isReadOnly
      />
    )
    expect(screen.getByRole('textbox', { name: 'JSON payload' })).toHaveAttribute('aria-required', 'true')
    expect(screen.getByRole('textbox', { name: 'JSON payload' })).toHaveAttribute('readonly')
    await user.click(screen.getByRole('button', { name: 'Open in new window' }))
    expect(screen.getByRole('textbox', { name: 'JSON payload expanded' })).toHaveAttribute('aria-required', 'true')
    expect(screen.getByRole('textbox', { name: 'JSON payload expanded' })).toHaveAttribute('readonly')
  })

  it('closes modal when close button is clicked', async () => {
    const user = userEvent.setup()
    render(<ExpandableCodeEditor {...defaultProps} modalTitle="Test Modal" />)

    // Open modal
    await user.click(screen.getByTestId('expand-button'))
    expect(screen.getByText('Test Modal')).toBeInTheDocument()

    // Click the primary close button in footer (not the X button)
    const closeButtons = screen.getAllByRole('button', { name: /close/i })
    const footerCloseButton = closeButtons.find((btn) => btn.classList.contains('pf-m-primary'))
    await user.click(footerCloseButton!)

    // Modal should be closed
    expect(screen.queryByText('Test Modal')).not.toBeInTheDocument()
  })

  it('calls onCodeChange when code is edited', async () => {
    const onCodeChange = vi.fn()
    const user = userEvent.setup()
    render(<ExpandableCodeEditor code="" onCodeChange={onCodeChange} />)

    const textarea = screen.getByTestId('code-textarea')
    await user.type(textarea, 'new code')

    expect(onCodeChange).toHaveBeenCalled()
  })

  it('uses custom aria-label when provided', () => {
    render(<ExpandableCodeEditor {...defaultProps} ariaLabel="Python script editor" />)

    // The mock applies aria-label to both the wrapper div and textarea
    const elements = screen.getAllByLabelText('Python script editor')
    expect(elements.length).toBeGreaterThan(0)
  })

  it('uses default modal title when not provided', async () => {
    const user = userEvent.setup()
    render(<ExpandableCodeEditor {...defaultProps} />)

    await user.click(screen.getByTestId('expand-button'))

    expect(screen.getByText('Edit script')).toBeInTheDocument()
  })

  it('describes the focused inline and expanded editors with text inside their own container', async () => {
    const user = userEvent.setup()
    const description = 'The sample is bound directly as input.'
    const { container } = render(
      <ExpandableCodeEditor {...defaultProps} ariaLabel="Sample JSON" description={description} />
    )
    const inline = screen.getByRole('textbox', { name: 'Sample JSON' })
    await user.click(inline)
    expect(inline).toHaveFocus()
    expect(inline).toHaveAccessibleDescription(description)
    expect(await axe(container)).toHaveNoViolations()

    await user.click(screen.getByRole('button', { name: 'Open in new window' }))
    const dialog = screen.getByRole('dialog')
    const expanded = within(dialog).getByRole('textbox', { name: 'Sample JSON expanded' })
    await user.click(expanded)
    expect(expanded).toHaveFocus()
    expect(expanded).toHaveAccessibleDescription(description)
    expect(within(dialog).getByText(description, { exact: true })).toBeInTheDocument()
    expect(expanded.getAttribute('aria-describedby')).not.toBe(inline.getAttribute('aria-describedby'))
    expect(await axe(dialog)).toHaveNoViolations()
  })

  it('uses custom modal title when provided', async () => {
    const user = userEvent.setup()
    render(<ExpandableCodeEditor {...defaultProps} modalTitle="Edit Python Script" />)

    await user.click(screen.getByTestId('expand-button'))

    expect(screen.getByText('Edit Python Script')).toBeInTheDocument()
  })

  it('renders two code editors when modal is open', async () => {
    const user = userEvent.setup()
    render(<ExpandableCodeEditor {...defaultProps} />)

    // Initially one editor
    expect(screen.getAllByTestId('code-editor')).toHaveLength(1)

    // Open modal
    await user.click(screen.getByTestId('expand-button'))

    // Now two editors (inline + modal)
    expect(screen.getAllByTestId('code-editor')).toHaveLength(2)
  })

  it('shows helper text in modal', async () => {
    const user = userEvent.setup()
    render(<ExpandableCodeEditor {...defaultProps} />)

    await user.click(screen.getByTestId('expand-button'))

    // Helper text should be visible
    expect(screen.getByText(/Enter or edit the code below/i)).toBeInTheDocument()
    expect(screen.getByText(/the code will still persist/i)).toBeInTheDocument()
  })

  it('calls onBlur with latest value when modal is closed after editing', async () => {
    const onBlur = vi.fn()
    const user = userEvent.setup()
    function EditorWithState() {
      const [code, setCode] = useState('initial')
      return <ExpandableCodeEditor code={code} onCodeChange={setCode} onBlur={onBlur} modalTitle="Test Modal" />
    }
    render(<EditorWithState />)

    await user.click(screen.getByTestId('expand-button'))
    const modalTextarea = within(screen.getByTestId('modal-code-editor')).getByRole('textbox')
    await user.clear(modalTextarea)
    await user.type(modalTextarea, 'edited in modal')

    const closeButton = screen
      .getAllByRole('button', { name: /close/i })
      .find((btn) => btn.classList.contains('pf-m-primary'))
    await user.click(closeButton!)

    expect(onBlur).toHaveBeenCalledWith('edited in modal')
  })

  it('calls onDropText when text is dropped from internal source', () => {
    const onDropText = vi.fn()
    render(<ExpandableCodeEditor {...defaultProps} onDropText={onDropText} />)

    const dropTarget = screen.getByTestId('inline-code-editor')
    const dataTransfer = {
      getData: (format: string) => {
        if (format === 'application/json') return '{"type":"syntara/input-field"}'
        if (format === 'text/plain') return '${node.field}'
        return ''
      },
      dropEffect: '',
    }

    fireEvent.drop(dropTarget, { dataTransfer })

    expect(onDropText).toHaveBeenCalledWith('${node.field}')
  })

  it('rejects drops from external sources without application/json', () => {
    const onDropText = vi.fn()
    render(<ExpandableCodeEditor {...defaultProps} onDropText={onDropText} />)

    const dropTarget = screen.getByTestId('inline-code-editor')
    const dataTransfer = {
      getData: (format: string) => (format === 'text/plain' ? 'malicious code' : ''),
      dropEffect: '',
    }

    fireEvent.drop(dropTarget, { dataTransfer })

    expect(onDropText).not.toHaveBeenCalled()
  })

  it('shows drop highlight on dragOver', () => {
    render(<ExpandableCodeEditor {...defaultProps} />)

    const dropTarget = screen.getByTestId('inline-code-editor')
    const dataTransfer = { dropEffect: '' }

    fireEvent.dragOver(dropTarget, { dataTransfer })

    expect(dropTarget.style.outlineWidth).toBe('2px')
    expect(dropTarget.style.outlineStyle).toBe('solid')
    expect(dropTarget.style.outlineColor).toBe('var(--pf-t--global--color--brand--default)')
  })

  it('removes drop highlight on dragLeave', () => {
    render(<ExpandableCodeEditor {...defaultProps} />)

    const dropTarget = screen.getByTestId('inline-code-editor')
    const dataTransfer = { dropEffect: '' }

    // First dragOver to add highlight
    fireEvent.dragOver(dropTarget, { dataTransfer })
    expect(dropTarget.style.outlineWidth).toBe('2px')

    // Then dragLeave to remove it
    fireEvent.dragLeave(dropTarget)
    expect(dropTarget.style.outlineWidth).toBe('')
  })

  it('does not call onDropText when no text/plain data is present', () => {
    const onDropText = vi.fn()
    render(<ExpandableCodeEditor {...defaultProps} onDropText={onDropText} />)

    const dropTarget = screen.getByTestId('inline-code-editor')
    const dataTransfer = {
      getData: () => '',
      dropEffect: '',
    }

    fireEvent.drop(dropTarget, { dataTransfer })

    expect(onDropText).not.toHaveBeenCalled()
  })
})
