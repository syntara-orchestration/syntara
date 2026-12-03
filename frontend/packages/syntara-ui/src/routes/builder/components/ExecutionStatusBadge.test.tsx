import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { axe } from 'vitest-axe'

import { ExecutionStatusBadge } from './ExecutionStatusBadge'
import styles from './ExecutionStatusBadge.module.css'

const badgeStylesheet = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), 'ExecutionStatusBadge.module.css'),
  'utf8'
)

function sourceModuleRuleStyle(localClassName: string, property: string): string {
  const blockPattern = new RegExp(`\\.${localClassName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`, 's')
  const match = blockPattern.exec(badgeStylesheet)
  if (!match) return ''

  const propertyPattern = new RegExp(`${property.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*:\\s*([^;]+)`, 'i')
  const propertyMatch = propertyPattern.exec(match[1])
  return propertyMatch?.[1].trim() ?? ''
}

describe('ExecutionStatusBadge', () => {
  it('renders pending status with neutral border', () => {
    render(<ExecutionStatusBadge status="pending" />)

    const badge = screen.getByLabelText('Pending')
    const style = badge.getAttribute('style') ?? ''
    expect(style).toContain('border-color: var(--pf-t--global--color--nonstatus--gray--300)')
    expect(style).toContain('border-style: solid')
  })

  it('renders running status with spinner', () => {
    render(<ExecutionStatusBadge status="running" />)

    const badge = screen.getByLabelText('Running')
    const style = badge.getAttribute('style') ?? ''
    expect(style).toContain('border-color: var(--pf-t--global--color--brand--default)')
    expect(style).toContain('border-style: solid')

    expect(screen.getByRole('progressbar')).toBeInTheDocument()
  })

  it('maps completed status to success styling', () => {
    render(<ExecutionStatusBadge status="completed" />)

    const badge = screen.getByLabelText('Success')
    const style = badge.getAttribute('style') ?? ''
    expect(style).toContain('border-color: var(--pf-t--global--color--status--success--default)')
  })

  it('maps failed status to error styling', () => {
    render(<ExecutionStatusBadge status="failed" />)

    const badge = screen.getByLabelText('Error')
    const style = badge.getAttribute('style') ?? ''
    expect(style).toContain('border-color: var(--pf-t--global--color--status--danger--default)')
  })

  it('maps retrying status to running styling with retry label', () => {
    render(<ExecutionStatusBadge status="retrying" retryCount={3} />)

    const badge = screen.getByLabelText('Retrying (3 retries)')
    const style = badge.getAttribute('style') ?? ''
    expect(style).toContain('border-color: var(--pf-t--global--color--brand--default)')
  })

  it('displays retry count in title when provided', () => {
    render(<ExecutionStatusBadge status="retrying" retryCount={3} />)

    const badge = screen.getByLabelText('Retrying (3 retries)')
    expect(badge).toHaveAttribute('title', 'Retrying (3 retries)')
  })

  it('renders skipped status with dashed border', () => {
    render(<ExecutionStatusBadge status="skipped" />)

    const badge = screen.getByLabelText('Skipped')
    const style = badge.getAttribute('style') ?? ''
    expect(style).toContain('border-color: var(--pf-t--global--color--nonstatus--gray--default)')
    expect(style).toContain('border-style: dashed')
  })

  it('renders waiting status with warning border for approval nodes', () => {
    render(<ExecutionStatusBadge status="waiting" />)

    const badge = screen.getByLabelText('Waiting for approval')
    const style = badge.getAttribute('style') ?? ''
    expect(style).toContain('border-color: var(--pf-t--global--color--status--warning--default)')
    expect(style).toContain('border-style: solid')
  })

  it('renders waiting status as waiting for input for form prompt nodes', () => {
    render(<ExecutionStatusBadge status="waiting" nodeType="form_prompt" />)

    const badge = screen.getByLabelText('Waiting for input')
    const style = badge.getAttribute('style') ?? ''
    expect(style).toContain('border-color: var(--pf-t--global--color--status--warning--default)')
  })

  it('renders waiting status as running for wait nodes', () => {
    render(<ExecutionStatusBadge status="waiting" nodeType="wait" />)

    const badge = screen.getByLabelText('Running')
    const style = badge.getAttribute('style') ?? ''
    expect(style).toContain('border-color: var(--pf-t--global--color--brand--default)')
  })

  it('renders cancelled status with muted border', () => {
    render(<ExecutionStatusBadge status="cancelled" />)

    const badge = screen.getByLabelText('Cancelled')
    const style = badge.getAttribute('style') ?? ''
    expect(style).toContain('border-color: var(--pf-t--global--color--nonstatus--gray--300)')
  })

  it('positions badge in bottom-right corner', () => {
    render(<ExecutionStatusBadge status="running" />)

    const anchor = screen.getByTestId('execution-status-badge-anchor')
    expect(anchor).toHaveClass(styles.badgeAnchor)
    expect(screen.getByLabelText('Running')).toHaveClass(styles.badgeCircle)

    expect(sourceModuleRuleStyle('badgeAnchor', 'position')).toBe('absolute')
    expect(sourceModuleRuleStyle('badgeAnchor', 'bottom')).toBe('-20px')
    expect(sourceModuleRuleStyle('badgeAnchor', 'right')).toBe('-20px')
    // happy-dom does not apply module rules to getComputedStyle; circle border is inline at runtime.
    expect(getComputedStyle(screen.getByLabelText('Running')).borderStyle).toBe('solid')
  })

  it('renders with correct size', () => {
    render(<ExecutionStatusBadge status="pending" />)

    const badge = screen.getByLabelText('Pending')
    expect(badge).toHaveClass(styles.badgeCircle)
    expect(screen.getByTestId('execution-status-badge-anchor')).toHaveClass(styles.badgeAnchor)
    expect(sourceModuleRuleStyle('badgeAnchor', 'width')).toBe('48px')
    expect(sourceModuleRuleStyle('badgeAnchor', 'height')).toBe('48px')
    expect(sourceModuleRuleStyle('badgeCircle', 'border-radius')).toBe('50%')
  })

  it('shows elapsed time under the badge for waiting form prompt nodes', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-10-01T12:00:00.000Z'))

    render(<ExecutionStatusBadge status="waiting" nodeType="form_prompt" startedAt="2026-10-01T11:59:30.000Z" />)

    expect(screen.getByText('30s')).toBeInTheDocument()
    expect(screen.getByLabelText('Waiting for input, elapsed 30s')).toBeInTheDocument()

    vi.useRealTimers()
  })

  it('has no accessibility violations', async () => {
    const { container } = render(<ExecutionStatusBadge status="waiting" />)
    const results = await axe(container)
    expect(results).toHaveNoViolations()
  })

  describe('replayed steps', () => {
    it('says in text that the step reused a previous run', () => {
      render(<ExecutionStatusBadge status="completed" replayed />)

      expect(screen.getByLabelText('Success — reused output from a previous run')).toBeInTheDocument()
    })

    it('marks the badge as replayed for styling and tests', () => {
      render(<ExecutionStatusBadge status="completed" replayed />)

      expect(screen.getByLabelText(/reused output/)).toHaveAttribute('data-replayed')
    })

    it('draws a dashed ring so the distinction is not colour-only', () => {
      render(<ExecutionStatusBadge status="completed" replayed />)

      const style = screen.getByLabelText(/reused output/).getAttribute('style') ?? ''
      expect(style).toContain('border-style: dashed')
    })

    it('keeps the retry count alongside the reused-output suffix', () => {
      render(<ExecutionStatusBadge status="completed" retryCount={2} replayed />)

      expect(screen.getByLabelText('Success (2 retries) — reused output from a previous run')).toBeInTheDocument()
    })

    it('leaves ordinary steps unmarked', () => {
      render(<ExecutionStatusBadge status="completed" />)

      const badge = screen.getByLabelText('Success')
      expect(badge).not.toHaveAttribute('data-replayed')
      expect(badge.getAttribute('style') ?? '').toContain('border-style: solid')
    })

    it('has no accessibility violations when replayed', async () => {
      const { container } = render(<ExecutionStatusBadge status="completed" replayed />)
      const results = await axe(container)
      expect(results).toHaveNoViolations()
    })

    it('identifies a retained failure in the accessible name and metadata', () => {
      render(<ExecutionStatusBadge status="failed" retainedFailure />)

      const badge = screen.getByLabelText('Error — Retained failure')
      expect(badge).toHaveAttribute('data-retained-failure')
      expect(badge).not.toHaveAttribute('data-replayed')
    })

    it('identifies reused trigger input without claiming the output was reused', () => {
      render(<ExecutionStatusBadge status="completed" triggerInputReused />)

      expect(
        screen.getByLabelText('Success — reused trigger input; output generated in this retry')
      ).toBeInTheDocument()
    })
  })
})
