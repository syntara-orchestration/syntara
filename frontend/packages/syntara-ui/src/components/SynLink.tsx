import { Button } from '@patternfly/react-core'
import { Link as TanStackLink } from '@tanstack/react-router'
import type { ComponentProps, MouseEvent as ReactMouseEvent, ReactNode, Ref } from 'react'

import { isModifiedNavClick } from '../app/isModifiedNavClick'

type ButtonOnClick = ComponentProps<typeof Button>['onClick']
type ButtonIcon = ComponentProps<typeof Button>['icon']
type ButtonVariant = ComponentProps<typeof Button>['variant']

type RouterLinkProps = React.AnchorHTMLAttributes<HTMLAnchorElement>

type NativeMouseModifierKey = 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey'

function defineNativeMouseProperty(event: globalThis.MouseEvent, key: NativeMouseModifierKey, value: boolean): void {
  if (!value || event[key]) return

  try {
    Object.defineProperty(event, key, { configurable: true, value: true })
  } catch {
    // Read-only native accessors: leave TanStack to read modifiers from the React event.
  }
}

function defineNativeMouseButton(event: globalThis.MouseEvent, button: number): void {
  if (button === 0 || event.button === button) return

  try {
    Object.defineProperty(event, 'button', { configurable: true, value: button })
  } catch {
    // Read-only native accessors in this runtime.
  }
}

function mirrorNavModifiersForRouter(event: ReactMouseEvent): void {
  if (!isModifiedNavClick(event)) return

  const native = event.nativeEvent
  if (!(native instanceof MouseEvent)) return

  // TanStack Router reads modifier keys from the click event; some runtimes (including
  // Playwright) only set them on the React synthetic event. Avoid direct assignment —
  // DOM MouseEvent modifier fields are read-only and throw in strict mode.
  defineNativeMouseProperty(native, 'metaKey', event.metaKey)
  defineNativeMouseProperty(native, 'ctrlKey', event.ctrlKey)
  defineNativeMouseProperty(native, 'shiftKey', event.shiftKey)
  defineNativeMouseProperty(native, 'altKey', event.altKey)
  defineNativeMouseButton(native, event.button)
}

/** Bridge PatternFly Button `href` to TanStack Router `to` for client-side navigation. */
export function TanStackRouterButtonLink({ href, children, onClick, ...rest }: RouterLinkProps) {
  return (
    <TanStackLink
      to={href ?? '/'}
      {...(rest as Omit<ComponentProps<typeof TanStackLink>, 'to' | 'children'>)}
      onClick={(event) => {
        mirrorNavModifiersForRouter(event)
        if (isModifiedNavClick(event)) {
          return
        }
        onClick?.(event)
      }}
    >
      {children}
    </TanStackLink>
  )
}

type SynLinkProps = {
  /** Route path to navigate to on click. */
  to: string
  children: ReactNode
  variant?: ButtonVariant
  icon?: ButtonIcon
  className?: string
  onClick?: ButtonOnClick
  ref?: Ref<HTMLAnchorElement>
}

/**
 * Application-level route link styled with PatternFly. It defaults to an inline
 * link and supports button variants for prominent navigation actions.
 */
export function SynLink({ to, children, variant = 'link', icon, className, onClick, ref }: Readonly<SynLinkProps>) {
  const handleClick: ButtonOnClick = (event) => {
    mirrorNavModifiersForRouter(event)
    if (isModifiedNavClick(event)) {
      return
    }
    onClick?.(event)
  }

  return (
    <Button
      ref={ref}
      variant={variant}
      isInline={variant === 'link'}
      icon={icon}
      component={TanStackRouterButtonLink}
      href={to}
      className={className}
      onClick={handleClick}
    >
      {children}
    </Button>
  )
}
