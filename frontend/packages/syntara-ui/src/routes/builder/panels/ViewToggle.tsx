import { ToggleGroup, ToggleGroupItem } from '@patternfly/react-core'
import { useId } from 'react'

import styles from './ViewToggle.module.css'

export type PanelView = 'schema' | 'table' | 'json'

type ViewToggleProps = {
  activeView: PanelView
  onChange: (view: PanelView) => void
  ariaLabel: string
  /** When false, tabs use intrinsic width (better in medium-width columns). */
  isFill?: boolean
  className?: string
}

const VIEW_OPTIONS: Array<{ label: string; value: PanelView }> = [
  { label: 'Schema', value: 'schema' },
  { label: 'Table', value: 'table' },
  { label: 'JSON', value: 'json' },
]

export function ViewToggle({ activeView, onChange, ariaLabel, isFill = true, className }: Readonly<ViewToggleProps>) {
  const idPrefix = useId()

  return (
    <div className={styles.root}>
      <ToggleGroup aria-label={ariaLabel} isCompact isFill={isFill} className={className}>
        {VIEW_OPTIONS.map((option) => (
          <ToggleGroupItem
            key={option.value}
            text={option.label}
            buttonId={`${idPrefix}-view-${option.value}`}
            isSelected={activeView === option.value}
            onChange={() => onChange(option.value)}
          />
        ))}
      </ToggleGroup>
    </div>
  )
}
