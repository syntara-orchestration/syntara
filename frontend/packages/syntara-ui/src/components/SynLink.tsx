import { Button } from '@patternfly/react-core'
import { Link as TanStackLink } from '@tanstack/react-router'
import type { ComponentProps, ReactNode, Ref } from 'react'

import type { AccessManagementDetailDestination } from '../app/typed-route-destinations'

type ButtonOnClick = ComponentProps<typeof Button>['onClick']
type ButtonIcon = ComponentProps<typeof Button>['icon']
type ButtonVariant = ComponentProps<typeof Button>['variant']

type RouterLinkProps = React.AnchorHTMLAttributes<HTMLAnchorElement> & {
  routeOptions?: AccessManagementDetailDestination
}

/** Bridge PatternFly Button hrefs and typed route options to TanStack Router. */
export function TanStackRouterButtonLink({ href, routeOptions, children, ...rest }: RouterLinkProps) {
  if (routeOptions) {
    return (
      <TanStackLink {...routeOptions} {...rest}>
        {children}
      </TanStackLink>
    )
  }

  return (
    <TanStackLink to={href ?? '/'} {...(rest as Omit<ComponentProps<typeof TanStackLink>, 'to' | 'children'>)}>
      {children}
    </TanStackLink>
  )
}

type SynLinkProps = {
  /** Route path or typed Access Management detail destination. */
  to: string | AccessManagementDetailDestination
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
  const linkTarget = typeof to === 'string' ? { href: to } : { href: to.to, routeOptions: to }

  return (
    <Button
      ref={ref}
      variant={variant}
      isInline={variant === 'link'}
      icon={icon}
      component={TanStackRouterButtonLink}
      {...linkTarget}
      className={className}
      onClick={onClick}
    >
      {children}
    </Button>
  )
}
