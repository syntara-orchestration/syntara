import { Button } from '@patternfly/react-core'
import { Link as TanStackLink } from '@tanstack/react-router'
import type { ComponentProps, ReactNode, Ref } from 'react'

type ButtonOnClick = ComponentProps<typeof Button>['onClick']
type ButtonIcon = ComponentProps<typeof Button>['icon']
type ButtonVariant = ComponentProps<typeof Button>['variant']

type RouterLinkProps = React.AnchorHTMLAttributes<HTMLAnchorElement>

/** Bridge PatternFly Button `href` to TanStack Router `to` for client-side navigation. */
export function TanStackRouterButtonLink({ href, children, ...rest }: RouterLinkProps) {
  const [to, query] = (href ?? '/').split('?')
  const search = query ? Object.fromEntries(new URLSearchParams(query)) : undefined
  // The destination is a runtime path, so this bridge cannot infer its search schema.
  return (
    <TanStackLink
      to={to}
      search={search as never}
      {...(rest as Omit<ComponentProps<typeof TanStackLink>, 'to' | 'children'>)}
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
