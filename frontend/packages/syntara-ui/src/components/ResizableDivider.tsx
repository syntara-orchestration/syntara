import { useCallback, useEffect, useRef, type CSSProperties } from 'react'

import styles from './ResizableDivider.module.css'

const KEYBOARD_STEP = 20
const HORIZONTAL_MIN_VALUE = 0
const HORIZONTAL_MAX_VALUE = 100
const VERTICAL_DEFAULT_MIN_VALUE = 15
const VERTICAL_DEFAULT_MAX_VALUE = 85
const DEFAULT_VERTICAL_VALUE = 33

const DIVIDER_STYLE: CSSProperties = {
  height: '6px',
  cursor: 'row-resize',
  background: 'var(--pf-t--global--border--color--default)',
  flexShrink: 0,
  position: 'relative',
  zIndex: 1,
  marginBlock: 'var(--pf-t--global--spacer--xs)',
  width: '20%',
  marginInline: 'auto',
  borderRadius: 'var(--pf-t--global--border--radius--small)',
}

const DIVIDER_HOVER_TARGET: CSSProperties = {
  position: 'absolute',
  top: '-3px',
  bottom: '-3px',
  left: 0,
  right: 0,
}

type SplitterSeparatorProps = Readonly<{
  orientation: 'horizontal' | 'vertical'
  onResize: (delta: number) => void
  onResizeEnd?: () => void
  currentValue?: number
  minValue?: number
  maxValue?: number
  ariaControls?: string
  'aria-label': string
}>

function SplitterSeparator({
  orientation,
  onResize,
  onResizeEnd,
  currentValue,
  minValue,
  maxValue,
  ariaControls,
  'aria-label': ariaLabel,
}: SplitterSeparatorProps) {
  const isVertical = orientation === 'vertical'
  const startCoordRef = useRef(0)
  const handlersRef = useRef<{ move: (e: MouseEvent) => void; up: () => void } | null>(null)

  const ariaValueNow = currentValue ?? (isVertical ? DEFAULT_VERTICAL_VALUE : 50)
  const ariaMin = minValue ?? (isVertical ? VERTICAL_DEFAULT_MIN_VALUE : HORIZONTAL_MIN_VALUE)
  const ariaMax = maxValue ?? (isVertical ? VERTICAL_DEFAULT_MAX_VALUE : HORIZONTAL_MAX_VALUE)

  const cleanup = useCallback(() => {
    if (handlersRef.current) {
      document.removeEventListener('mousemove', handlersRef.current.move)
      document.removeEventListener('mouseup', handlersRef.current.up)
      handlersRef.current = null
    }
    document.body.style.cursor = ''
    document.body.style.userSelect = ''
  }, [])

  useEffect(() => {
    return () => cleanup()
  }, [cleanup])

  const handleMouseDown = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault()
      startCoordRef.current = isVertical ? e.clientX : e.clientY
      document.body.style.cursor = isVertical ? 'col-resize' : 'row-resize'
      document.body.style.userSelect = 'none'

      const move = (ev: MouseEvent) => {
        const currentCoord = isVertical ? ev.clientX : ev.clientY
        const delta = currentCoord - startCoordRef.current
        startCoordRef.current = currentCoord
        onResize(delta)
      }
      const up = () => {
        cleanup()
        onResizeEnd?.()
      }

      handlersRef.current = { move, up }
      document.addEventListener('mousemove', move)
      document.addEventListener('mouseup', up)
    },
    [cleanup, isVertical, onResize, onResizeEnd]
  )

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (isVertical) {
        if (e.key === 'ArrowLeft') {
          e.preventDefault()
          onResize(-KEYBOARD_STEP)
          onResizeEnd?.()
        } else if (e.key === 'ArrowRight') {
          e.preventDefault()
          onResize(KEYBOARD_STEP)
          onResizeEnd?.()
        }
        return
      }

      if (e.key === 'ArrowUp') {
        e.preventDefault()
        onResize(-KEYBOARD_STEP)
      } else if (e.key === 'ArrowDown') {
        e.preventDefault()
        onResize(KEYBOARD_STEP)
      }
    },
    [isVertical, onResize, onResizeEnd]
  )

  return (
    /* eslint-disable jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/no-noninteractive-tabindex -- WAI-ARIA window splitter pattern */
    <div
      role="separator"
      aria-orientation={orientation}
      aria-label={ariaLabel}
      aria-controls={ariaControls}
      aria-valuenow={ariaValueNow}
      aria-valuemin={ariaMin}
      aria-valuemax={ariaMax}
      tabIndex={0}
      className={isVertical ? styles.dividerVertical : undefined}
      style={isVertical ? undefined : DIVIDER_STYLE}
      onMouseDown={handleMouseDown}
      onKeyDown={handleKeyDown}
    >
      <div
        className={isVertical ? styles.hoverTargetVertical : undefined}
        style={isVertical ? undefined : DIVIDER_HOVER_TARGET}
      />
    </div>
  )
}

type ResizableDividerProps = {
  onResize: (deltaY: number) => void
  currentValue?: number
}

export function ResizableDivider({ onResize, currentValue = 50 }: Readonly<ResizableDividerProps>) {
  return (
    <SplitterSeparator
      orientation="horizontal"
      onResize={onResize}
      currentValue={currentValue}
      aria-label="Resize canvas and details panel"
    />
  )
}

type ResizableColumnDividerProps = {
  onResize: (deltaX: number) => void
  onResizeEnd: () => void
  currentValue?: number
  minValue?: number
  maxValue?: number
  ariaControls?: string
  'aria-label': string
}

export function ResizableColumnDivider({
  onResize,
  onResizeEnd,
  currentValue = DEFAULT_VERTICAL_VALUE,
  minValue = VERTICAL_DEFAULT_MIN_VALUE,
  maxValue = VERTICAL_DEFAULT_MAX_VALUE,
  ariaControls,
  'aria-label': ariaLabel,
}: Readonly<ResizableColumnDividerProps>) {
  return (
    <SplitterSeparator
      orientation="vertical"
      onResize={onResize}
      onResizeEnd={onResizeEnd}
      currentValue={currentValue}
      minValue={minValue}
      maxValue={maxValue}
      ariaControls={ariaControls}
      aria-label={ariaLabel}
    />
  )
}
