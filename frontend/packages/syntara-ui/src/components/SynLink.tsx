import { createLink } from '@tanstack/react-router'
import type { LinkComponent, LinkComponentProps } from '@tanstack/react-router'
import type { AnchorHTMLAttributes, ComponentProps, HTMLAttributes, ReactNode, Ref } from 'react'

import { SynButton } from './SynButton'

type ButtonIcon = ComponentProps<typeof SynButton>['icon']
type ButtonVariant = ComponentProps<typeof SynButton>['variant']
type AnchorSpecificProps = Omit<AnchorHTMLAttributes<HTMLAnchorElement>, keyof HTMLAttributes<HTMLElement> | 'type'>

type SynLinkHostCommonProps = Omit<HTMLAttributes<HTMLElement>, 'type'> &
  AnchorSpecificProps & {
    ref?: Ref<HTMLAnchorElement>
  }

type SynLinkButtonProps = SynLinkHostCommonProps & {
  /** PatternFly visual style; defaults to the inline link variant. */
  variant?: ButtonVariant
  /**
   * Render with PatternFly's inline link styling (dotted underline, text baseline).
   * Defaults to true for the link variant. Pass false for link buttons placed
   * alongside other buttons (for example a form footer Cancel next to Save),
   * which should use PatternFly's default link-button style instead.
   */
  isInline?: boolean
  /** Optional icon; only used when rendering the styled link. */
  icon?: ButtonIcon
  /** Keeps the styled link focusable while preventing activation. */
  isAriaDisabled?: ComponentProps<typeof SynButton>['isAriaDisabled']
  /** Render a router anchor directly so menu semantics apply to the link itself. */
  asMenuItem?: false
  type?: never
}

type SynLinkMenuProps = SynLinkHostCommonProps & {
  /** Render a router anchor directly so menu semantics apply to the link itself. */
  asMenuItem: true
  type?: string
  variant?: never
  icon?: never
  isAriaDisabled?: never
  isInline?: never
}

type SynLinkHostProps = SynLinkButtonProps | SynLinkMenuProps

/** PatternFly host element used by TanStack Router's custom-link adapter. */
function SynLinkHost(props: SynLinkHostProps) {
  const { asMenuItem, children, ref, type, variant, icon, isAriaDisabled, isInline, ...anchorProps } = props

  if (asMenuItem) {
    return (
      <a {...anchorProps} ref={ref} type={type}>
        {children}
      </a>
    )
  }

  const buttonVariant = variant ?? 'link'
  return (
    <SynButton
      {...anchorProps}
      ref={ref}
      component="a"
      variant={buttonVariant}
      isInline={isInline ?? buttonVariant === 'link'}
      icon={icon}
      isAriaDisabled={isAriaDisabled}
    >
      {children}
    </SynButton>
  )
}

const RouterSynLink = createLink(SynLinkHost)

/** TanStack link props accepted by menu-link adapters whose target comes from context. */
export type SynLinkMenuItemProps = Omit<
  LinkComponentProps<typeof SynLinkHost>,
  'to' | 'children' | 'asMenuItem' | 'variant' | 'icon' | 'isAriaDisabled' | 'isInline' | 'type'
> & {
  children: ReactNode
}

/**
 * Application route link styled with PatternFly. TanStack Router's link options
 * pass through, and the rendered anchor preserves modified-click navigation.
 */
export const SynLink: LinkComponent<typeof SynLinkHost> = (props) => <RouterSynLink {...props} />
