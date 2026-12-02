import { SearchInput } from '@patternfly/react-core'

type JsonFindControlProps = {
  /** Placeholder shown in the field. */
  label: string
  /** Accessible name. Falls back to `label` when the placeholder and name should match. */
  ariaLabel?: string
  value: string
  onChange: (value: string) => void
  /** "N matches" or "No matches". Omit while the query is empty. */
  matchStatus?: string
}

/**
 * PatternFly find field. The match badge is visual. The status element announces
 * count changes without taking focus from the textbox.
 */
export function JsonFindControl({ label, ariaLabel, value, onChange, matchStatus }: Readonly<JsonFindControlProps>) {
  return (
    <>
      <SearchInput
        placeholder={label}
        aria-label={ariaLabel ?? label}
        value={value}
        onChange={(_event, nextValue) => onChange(nextValue)}
        onClear={() => onChange('')}
        resultsCount={matchStatus}
        resultsCountContext=""
      />
      <span className="pf-v6-u-screen-reader" role="status" aria-live="polite" aria-atomic="true">
        {matchStatus ?? ''}
      </span>
    </>
  )
}
