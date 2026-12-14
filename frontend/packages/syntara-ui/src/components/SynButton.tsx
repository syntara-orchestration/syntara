import { Button as PatternFlyButton } from '@patternfly/react-core'
import type { ButtonProps as PatternFlyButtonProps } from '@patternfly/react-core'
import { forwardRef, type ElementRef } from 'react'

export type SynButtonProps = Omit<PatternFlyButtonProps, 'size'> & {
  /** Defaults to compact `sm` sizing for application action buttons. */
  size?: PatternFlyButtonProps['size']
}

/**
 * PatternFly action button with compact sizing by default.
 * Use this instead of importing `Button` from `@patternfly/react-core` directly.
 */
export const SynButton = forwardRef<ElementRef<typeof PatternFlyButton>, SynButtonProps>(function SynButton(
  { size = 'sm', ...props },
  ref
) {
  return <PatternFlyButton ref={ref} size={size} {...props} />
})
