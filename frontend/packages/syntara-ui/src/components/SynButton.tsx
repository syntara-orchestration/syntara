import { Button as PatternFlyButton } from '@patternfly/react-core'
import type { ButtonProps as PatternFlyButtonProps } from '@patternfly/react-core'
import type { ComponentRef, Ref } from 'react'

export type SynButtonProps = Omit<PatternFlyButtonProps, 'size'> & {
  /**
   * Defaults to `sm` for action buttons. `control` buttons default to PatternFly `default`
   * so they align with adjacent inputs in an `InputGroup` until filter/table density is compact.
   */
  size?: PatternFlyButtonProps['size']
  /** React 19: `ref` is a regular prop (no `forwardRef`). */
  ref?: Ref<ComponentRef<typeof PatternFlyButton>>
}

function resolveSynButtonSize(
  variant: PatternFlyButtonProps['variant'],
  size: PatternFlyButtonProps['size'] | undefined
): PatternFlyButtonProps['size'] {
  if (size !== undefined) return size
  if (variant === 'control') return 'default'
  return 'sm'
}

/**
 * PatternFly action button with compact sizing by default.
 * Use this instead of importing `Button` from `@patternfly/react-core` directly.
 */
export function SynButton({ ref, size, variant, ...props }: SynButtonProps) {
  return <PatternFlyButton ref={ref} variant={variant} size={resolveSynButtonSize(variant, size)} {...props} />
}
