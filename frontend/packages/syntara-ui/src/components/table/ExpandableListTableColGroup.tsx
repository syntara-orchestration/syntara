import tableLayoutStyles from './expandableListTable.module.css'

type ExpandableListTableColGroupProps = {
  /** Includes a narrow column before the expand column for bulk row selection. */
  withSelect?: boolean
  /** Number of data columns after the leading control columns. */
  dataColumnCount: number
}

/** Keeps expand (and optional select) columns from consuming excess width in expandable list tables. */
export function ExpandableListTableColGroup({
  withSelect = false,
  dataColumnCount,
}: Readonly<ExpandableListTableColGroupProps>) {
  return (
    <colgroup data-testid="expandable-list-table-colgroup">
      {withSelect ? (
        <col className={tableLayoutStyles.controlCol} data-testid="expandable-list-table-select-col" />
      ) : null}
      <col className={tableLayoutStyles.controlCol} data-testid="expandable-list-table-expand-col" />
      {Array.from({ length: dataColumnCount }, (_, index) => (
        <col key={`data-col-${index}`} data-testid="expandable-list-table-data-col" />
      ))}
    </colgroup>
  )
}
