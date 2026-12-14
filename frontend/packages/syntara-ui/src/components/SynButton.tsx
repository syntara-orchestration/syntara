import { Button as PatternFlyButton } from '@patternfly/react-core'
import type { ButtonProps as PatternFlyButtonProps } from '@patternfly/react-core'
import type { ComponentRef, Ref } from 'react'

export type SynButtonProps = Omit<PatternFlyButtonProps, 'size'> & {
  /** Defaults to compact `sm` sizing for application action buttons. */
  size?: PatternFlyButtonProps['size']
  /** React 19: `ref` is a regular prop (no `forwardRef`). */
  ref?: Ref<ComponentRef<typeof PatternFlyButton>>
}

/**
 * PatternFly action button with compact sizing by default.
 * Use this instead of importing `Button` from `@patternfly/react-core` directly.
 */
export function SynButton({ ref, size = 'sm', ...props }: SynButtonProps) {
  return <PatternFlyButton ref={ref} size={size} {...props} />
}
