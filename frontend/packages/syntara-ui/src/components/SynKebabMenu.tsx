import { Divider, Dropdown, DropdownItem, DropdownList, MenuToggle } from '@patternfly/react-core'
import type { MenuToggleElement, TooltipProps } from '@patternfly/react-core'
import { RhUiEllipsisVerticalFillIcon } from '@patternfly/react-icons'
import { createContext, use, useCallback, useEffect, useId, useRef, useState } from 'react'

import { SynLink } from './SynLink'
import type { SynLinkMenuItemProps } from './SynLink'

export type KebabAction = {
  /** Unique identifier for this action, used as the React `key`. */
  key: string
  /** Label content rendered inside the dropdown item. Omit for separators. */
  title?: React.ReactNode
  /** In-app route for navigation actions (renders a router link when enabled). */
  href?: string
  /** Callback fired when the item is clicked (ignored when `isAriaDisabled`). */
  onClick?: () => void
  /** Render a visual divider instead of a clickable item. */
  isSeparator?: boolean
  /** Apply danger styling (red text). Automatically suppressed when `isAriaDisabled`. */
  isDanger?: boolean
  /** Fully disable the item (removes it from the tab order). */
  isDisabled?: boolean
  /** Visually disable the item while keeping it focusable for assistive technology. */
  isAriaDisabled?: boolean
  /** Tooltip shown on hover — typically used to explain why the item is disabled. */
  tooltipProps?: TooltipProps
}

type SynKebabMenuProps = Readonly<{
  actions: KebabAction[]
  /** Accessible label for the toggle button — must be unique per context (e.g. per table row). */
  'aria-label': string
  /** Called when the dropdown opens or closes. */
  onOpenChange?: (isOpen: boolean) => void
}>

/** Ensures only one SynKebabMenu is open at a time across the app. */
const openMenuClosers = new Map<string, () => void>()
const kebabMenuLinkTarget = createContext<string | null>(null)

type KebabMenuRouterLinkProps = SynLinkMenuItemProps

function KebabMenuRouterLink({
  children,
  className,
  id,
  role,
  tabIndex,
  'aria-current': ariaCurrent,
  'aria-label': ariaLabel,
  onClick,
  ref,
}: KebabMenuRouterLinkProps) {
  const to = use(kebabMenuLinkTarget)
  if (to === null) {
    throw new Error('Kebab menu route links require a route target.')
  }

  return (
    <SynLink
      to={to}
      asMenuItem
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
    </SynLink>
  )
}

function KebabToggle({
  toggleRef,
  isExpanded,
  ariaLabel,
  onToggle,
}: Readonly<{
  toggleRef: React.Ref<MenuToggleElement>
  isExpanded: boolean
  ariaLabel: string
  onToggle: () => void
}>) {
  return (
    <MenuToggle ref={toggleRef} variant="plain" onClick={onToggle} isExpanded={isExpanded} aria-label={ariaLabel}>
      <RhUiEllipsisVerticalFillIcon />
    </MenuToggle>
  )
}

export function SynKebabMenu({ actions, 'aria-label': ariaLabel, onOpenChange }: SynKebabMenuProps) {
  const menuId = useId()
  const [isOpen, setIsOpen] = useState(false)
  const toggleRef = useRef<MenuToggleElement>(null)

  useEffect(() => {
    openMenuClosers.set(menuId, () => setIsOpen(false))
    return () => {
      openMenuClosers.delete(menuId)
    }
  }, [menuId])

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (nextOpen) {
        for (const [id, close] of openMenuClosers) {
          if (id !== menuId) {
            close()
          }
        }
      }
      setIsOpen(nextOpen)
      onOpenChange?.(nextOpen)
    },
    [menuId, onOpenChange]
  )

  const renderToggle = useCallback(
    (ref: React.Ref<MenuToggleElement>) => (
      <KebabToggle
        toggleRef={(node: MenuToggleElement | null) => {
          toggleRef.current = node
          if (typeof ref === 'function') ref(node)
          else if (ref && typeof ref === 'object') ref.current = node
        }}
        isExpanded={isOpen}
        ariaLabel={ariaLabel}
        onToggle={() => handleOpenChange(!isOpen)}
      />
    ),
    [isOpen, ariaLabel, handleOpenChange]
  )

  const handleItemClick = useCallback(
    (action: KebabAction) => {
      if (action.isAriaDisabled) return
      action.onClick?.()
      handleOpenChange(false)
      // PF Dropdown asynchronously returns focus to the toggle on close.
      // If the action opened a modal (which sets aria-hidden on #root),
      // this async focus-return triggers a browser warning. Blur the toggle
      // to prevent focus from landing inside the aria-hidden subtree.
      requestAnimationFrame(() => {
        toggleRef.current?.blur()
      })
    },
    [handleOpenChange]
  )

  return (
    <Dropdown isOpen={isOpen} onOpenChange={handleOpenChange} popperProps={{ position: 'end' }} toggle={renderToggle}>
      <DropdownList>
        {actions.map((action) => {
          if (action.isSeparator) {
            return <Divider key={action.key} />
          }
          const useRouterLink = Boolean(action.href) && !action.isAriaDisabled && !action.isDisabled
          const menuItemProps = {
            isDanger: action.isDanger && !action.isAriaDisabled,
            isDisabled: action.isDisabled,
            isAriaDisabled: action.isAriaDisabled,
            tooltipProps: action.tooltipProps,
          }

          if (useRouterLink) {
            return (
              <kebabMenuLinkTarget.Provider key={action.key} value={action.href ?? null}>
                <DropdownItem
                  {...menuItemProps}
                  component={KebabMenuRouterLink}
                  onClick={() => handleOpenChange(false)}
                >
                  {action.title}
                </DropdownItem>
              </kebabMenuLinkTarget.Provider>
            )
          }

          return (
            <DropdownItem key={action.key} {...menuItemProps} onClick={() => handleItemClick(action)}>
              {action.title}
            </DropdownItem>
          )
        })}
      </DropdownList>
    </Dropdown>
  )
}
