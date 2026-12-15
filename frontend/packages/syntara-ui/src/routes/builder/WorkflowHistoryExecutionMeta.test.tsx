import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { ExecutionHistoryCompactMeta, ExecutionHistoryLegacyMeta } from './WorkflowHistoryExecutionMeta'

vi.mock('../../hooks/routing/Link', () => ({
  Link: ({ href, children, ...props }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}))

describe('ExecutionHistoryLegacyMeta', () => {
  it('renders elapsed time, run id, and version link', () => {
    render(
      <ExecutionHistoryLegacyMeta
        elapsedLabel="Elapsed time: 1m 0s"
        runIdLabel="Run ID: abcd1234"
        versionHref="/workflows/wf/versions/2"
        versionName="release candidate"
      />
    )

    expect(screen.getByText('Elapsed time: 1m 0s')).toBeInTheDocument()
    expect(screen.getByText('Run ID: abcd1234')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /release candidate/ })).toHaveAttribute('href', '/workflows/wf/versions/2')
  })

  it('renders retried-from metadata when present', () => {
    render(
      <ExecutionHistoryLegacyMeta
        elapsedLabel="Elapsed time: -"
        runIdLabel={null}
        versionHref={null}
        retriedFromExecutionId="abcdef12-3456-7890-abcd-ef1234567890"
      />
    )

    expect(screen.getByText('Retried from: abcdef12')).toBeInTheDocument()
  })
})

describe('ExecutionHistoryCompactMeta', () => {
  it('joins elapsed and run id without prefixes on one line', () => {
    render(
      <ExecutionHistoryCompactMeta elapsedLabel="Elapsed time: 2m" runIdLabel="Run ID: 12345678" versionHref={null} />
    )

    const line = screen.getByText(/2m · 12345678/)
    expect(line).toBeInTheDocument()
    expect(line).toHaveAttribute('title', '2m · 12345678')
  })

  it('appends linked version name in a shrinkable slot beside the compact prefix', () => {
    render(
      <ExecutionHistoryCompactMeta
        elapsedLabel="Elapsed time: 30s"
        runIdLabel="Run ID: abcd1234"
        versionHref="/workflows/wf/versions/3"
        versionName="prod"
      />
    )

    expect(screen.getByText('30s · abcd1234')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /prod/ })).toBeInTheDocument()
  })

  it('omits run id segment when runIdLabel is null', () => {
    render(<ExecutionHistoryCompactMeta elapsedLabel="Elapsed time: 5s" runIdLabel={null} versionHref={null} />)

    expect(screen.getByText('5s')).toHaveAttribute('title', '5s')
  })

  it('uses execution timestamp when version name is missing', () => {
    render(
      <ExecutionHistoryCompactMeta
        elapsedLabel="Elapsed time: 1s"
        runIdLabel={null}
        versionHref="/workflows/wf/versions/1"
        versionCreatedAt="2024-06-14T10:00:00Z"
      />
    )

    expect(screen.getByText(/Jun 14, 2024/)).toBeInTheDocument()
  })
})
