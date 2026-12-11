import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { axe } from 'vitest-axe'

import { ExpandableListTableColGroup } from './ExpandableListTableColGroup'

describe('ExpandableListTableColGroup', () => {
  it('renders expand plus data columns', () => {
    render(
      <table>
        <ExpandableListTableColGroup dataColumnCount={3} />
      </table>
    )

    expect(screen.getByTestId('expandable-list-table-colgroup')).toBeInTheDocument()
    expect(screen.getByTestId('expandable-list-table-expand-col')).toBeInTheDocument()
    expect(screen.getAllByTestId('expandable-list-table-data-col')).toHaveLength(3)
  })

  it('renders select, expand, and data columns when withSelect is set', () => {
    render(
      <table>
        <ExpandableListTableColGroup withSelect dataColumnCount={2} />
      </table>
    )

    expect(screen.getByTestId('expandable-list-table-select-col')).toBeInTheDocument()
    expect(screen.getByTestId('expandable-list-table-expand-col')).toBeInTheDocument()
    expect(screen.getAllByTestId('expandable-list-table-data-col')).toHaveLength(2)
  })

  it('renders only the expand column when there are zero data columns', () => {
    render(
      <table>
        <ExpandableListTableColGroup dataColumnCount={0} />
      </table>
    )

    expect(screen.getByTestId('expandable-list-table-expand-col')).toBeInTheDocument()
    expect(screen.queryAllByTestId('expandable-list-table-data-col')).toHaveLength(0)
  })

  it('has no accessibility violations', async () => {
    const { container } = render(
      <table>
        <ExpandableListTableColGroup dataColumnCount={1} />
      </table>
    )
    expect(await axe(container)).toHaveNoViolations()
  })
})
