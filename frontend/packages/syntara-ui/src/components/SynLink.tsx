import { Button } from '@patternfly/react-core'
import { Link as TanStackLink } from '@tanstack/react-router'
import type { AriaAttributes, ComponentProps, HTMLAttributes, MouseEventHandler, ReactNode, Ref } from 'react'

type ButtonIcon = ComponentProps<typeof Button>['icon']
type ButtonVariant = ComponentProps<typeof Button>['variant']

type RouterLinkProps = React.AnchorHTMLAttributes<HTMLAnchorElement>

/** Bridge PatternFly Button `href` to TanStack Router `to` for client-side navigation. */
export function TanStackRouterButtonLink({ href, children, ...rest }: RouterLinkProps) {
  return (
    <TanStackLink to={href ?? '/'} {...(rest as Omit<ComponentProps<typeof TanStackLink>, 'to' | 'children'>)}>
      {children}
    </TanStackLink>
  )
}

export type SynLinkMenuItemProps = Readonly<{
  children: ReactNode
  className?: string
  id?: string
  role?: HTMLAttributes<HTMLAnchorElement>['role']
  tabIndex?: number
  'aria-current'?: AriaAttributes['aria-current']
  'aria-label'?: string
  onClick?: MouseEventHandler<HTMLAnchorElement>
  ref?: Ref<HTMLAnchorElement>
}>

type SynLinkProps = Readonly<{
  /** Route path to navigate to on click. */
  to: string
  children: ReactNode
  variant?: ButtonVariant
  icon?: ButtonIcon
  className?: string
  onClick?: MouseEventHandler<Element>
  ref?: Ref<HTMLAnchorElement>
  id?: string
  role?: HTMLAttributes<HTMLAnchorElement>['role']
  tabIndex?: number
  'aria-current'?: AriaAttributes['aria-current']
  'aria-label'?: string
  /** Render the router anchor directly so menu styling and keyboard behavior apply to it. */
  asMenuItem?: boolean
}>

/**
 * Application-level route link styled with PatternFly. It defaults to an inline
 * link and supports button variants for prominent navigation actions. The
 * `asMenuItem` option renders the router link directly so PatternFly menu styling
 * and keyboard behavior can apply to the link itself.
 */
export function SynLink({
  to,
  children,
  variant = 'link',
  icon,
  className,
  onClick,
  ref,
  asMenuItem = false,
  id,
  role,
  tabIndex,
  'aria-current': ariaCurrent,
  'aria-label': ariaLabel,
}: SynLinkProps) {
  if (asMenuItem) {
    return (
      <TanStackLink
        to={to}
        className={className}
        id={id}
        role={role}
        tabIndex={tabIndex}
        aria-current={ariaCurrent}
        aria-label={ariaLabel}
        onClick={onClick}
        ref={ref}
      >
        {children}
      </TanStackLink>
    )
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
      onClick={onClick}
    >
      {children}
    </Button>
  )
}
