import {
  Brand,
  Button,
  CompassDockMain,
  Divider,
  Dropdown,
  DropdownItem,
  DropdownList,
  Masthead,
  MastheadBrand,
  MastheadContent,
  MastheadLogo,
  MastheadMain,
  MastheadToggle,
  MenuToggle,
  Nav,
  NavExpandable,
  NavItem,
  NavList,
  Toolbar,
  ToolbarContent,
  ToolbarGroup,
  ToolbarItem,
  Tooltip,
} from '@patternfly/react-core'
import type { MenuToggleElement } from '@patternfly/react-core'
import { RhUiProfileFillIcon, RhUiQuestionMarkCircleIcon } from '@patternfly/react-icons'
import { Link, useRouterState } from '@tanstack/react-router'
import { useMemo, useRef, useState } from 'react'

import { authClient } from '../client'
import { useAlerts } from '../providers/alerts/AlertContext'
import { useBrand } from '../providers/brand/useBrand'
import { useColorScheme } from '../providers/theme/useColorScheme'
import { useAuthStore } from '../stores/useAuthStore'
import { getErrorMessage } from '../utils/apiErrors'
import { detachPromise } from '../utils/detachPromise'
import { useDocLink } from '../utils/docs/useDocLink'

import { AppRoute } from './AppRoute'
import type { TNavigationItem } from './navigationItems'
import { ThemeMenu } from './ThemeMenu'
import { useDockState } from './useDockState'
import { useFilteredNavigationItems } from './useFilteredNavigationItems'
import { useUnsavedChanges } from './useUnsavedChanges'

function MastheadHomeLink(props: React.ComponentProps<typeof Link>) {
  return <Link {...props} to="/" />
}

function findFirstEnabledPath(item: TNavigationItem): string {
  if (item.children?.length) {
    return item.children[0].path
  }
  return item.path
}

/** Items with multiple children render as expandable groups instead of direct links. */
type RouterNavLinkProps = React.AnchorHTMLAttributes<HTMLAnchorElement>

/** Adapts PatternFly's `href` prop to TanStack Router's `to` prop. */
function RouterNavLink({ href, children, ...rest }: RouterNavLinkProps) {
  return (
    <Link to={href ?? '/'} {...(rest as Omit<React.ComponentProps<typeof Link>, 'to' | 'children'>)}>
      {children}
    </Link>
  )
}

function eventHasNavModifiers(
  event: Pick<MouseEvent, 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'button'>
): boolean {
  return (
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey ||
    (event.button !== undefined && event.button !== 0)
  )
}

/** Returns true when a click uses a modifier key or a non-primary mouse button. */
function isModifiedClick(event: React.SyntheticEvent | undefined): boolean {
  if (!event) return false

  // Prefer React's coalesced fields so Playwright modifier clicks are detected even when
  // nativeEvent is not a MouseEvent instance in some runtimes.
  if (eventHasNavModifiers(event as React.MouseEvent)) {
    return true
  }

  const native = event.nativeEvent
  if (native instanceof globalThis.MouseEvent) {
    return eventHasNavModifiers(native)
  }

  return false
}

function hasDropdownChildren(item: TNavigationItem): boolean {
  return (item.children?.length ?? 0) > 1
}

function createNavItemRefs(items: TNavigationItem[]) {
  const refs: Record<string, React.RefObject<HTMLAnchorElement | null>> = {}
  items.forEach((item) => {
    refs[item.path] = { current: null }
  })
  return refs
}

function createExpandableRefs(items: TNavigationItem[]) {
  const refs: Record<string, React.RefObject<HTMLButtonElement | null>> = {}
  items.forEach((item) => {
    if (hasDropdownChildren(item)) {
      refs[item.path] = { current: null }
    }
  })
  return refs
}

function navigateToNavItem(
  itemId: string | number,
  to: string | undefined,
  visibleItems: TNavigationItem[],
  requestNavigation: (path: string) => void
) {
  if (to) {
    requestNavigation(to)
    return
  }

  const item = visibleItems.find((navItem) => navItem.path === itemId)
  if (item) requestNavigation(findFirstEnabledPath(item))
}

function openExternalDoc(url: string) {
  globalThis.open(url, '_blank', 'noopener,noreferrer')
}

function getNavGroupId(itemPath: string): string {
  return `nav-expandable-${itemPath.replaceAll('/', '-')}`
}

function NavExpandableItem({
  item,
  isActive,
  isExpanded,
  isMobile,
  buttonRef,
  location,
  onExpand,
}: Readonly<{
  item: TNavigationItem
  isActive: boolean
  isExpanded: boolean
  isMobile: boolean
  buttonRef?: React.RefObject<HTMLButtonElement | null>
  location: string
  onExpand: (event: React.MouseEvent<HTMLButtonElement>, isExpanded: boolean) => void
}>) {
  const enabledChildren = item.children ?? []
  const groupId = getNavGroupId(item.path)

  /* v8 ignore start -- phantom branches from compiled JSX props and map callback */
  return (
    <NavExpandable
      title={item.label}
      icon={item.icon}
      groupId={groupId}
      hasExpandableIcon={!isMobile}
      isExpanded={isExpanded}
      isActive={isActive}
      id={`nav-${item.path.replaceAll('/', '-')}`}
      buttonProps={{
        'aria-label': item.label,
        ...(buttonRef ? { ref: buttonRef } : {}),
      }}
      aria-label={item.label}
      onExpand={onExpand}
    >
      {enabledChildren.map((child) => (
        <NavItem
          key={child.path}
          id={`nav-${child.path.replaceAll('/', '-')}`}
          groupId={groupId}
          itemId={child.path}
          to={child.path}
          component={RouterNavLink}
          isActive={location.startsWith(child.path)}
          icon={child.icon}
        >
          {child.label}
        </NavItem>
      ))}
    </NavExpandable>
  )
  /* v8 ignore stop */
}

function UserMenuDropdown({
  showTooltip,
  requestNavigation,
}: Readonly<{ showTooltip: boolean; requestNavigation: (path: string) => void }>) {
  const [isOpen, setIsOpen] = useState(false)
  const userMenuRef = useRef<MenuToggleElement>(null)
  const logout = useAuthStore((s) => s.logout)
  const { showAlert } = useAlerts()
  const { data: currentUser } = authClient.useQuery('get', '/auth/me')
  const username = currentUser?.username ?? 'User'

  const handleLogoutClick = () => {
    setIsOpen(false)
    detachPromise(logout(), {
      onReject: (error: unknown) => {
        showAlert({
          title: 'Sign out failed',
          description: getErrorMessage(error),
          variant: 'danger',
          autoDismiss: false,
        })
      },
    })
  }

  const handleProfileClick = (event: React.MouseEvent | undefined) => {
    if (isModifiedClick(event)) {
      event?.stopPropagation()
      return
    }

    event?.preventDefault()
    setIsOpen(false)
    requestNavigation(AppRoute.MyProfile.Root)
  }

  /* v8 ignore start -- phantom branches from compiled JSX props */
  const toggle = (dropdownRef: React.Ref<MenuToggleElement>) => (
    <MenuToggle
      ref={(element) => {
        userMenuRef.current = element
        if (typeof dropdownRef === 'function') {
          dropdownRef(element)
        } else if (dropdownRef) {
          dropdownRef.current = element
        }
      }}
      isExpanded={isOpen}
      variant="plain"
      icon={<RhUiProfileFillIcon />}
      isDocked
      aria-label="User menu"
      onClick={() => setIsOpen(!isOpen)}
    >
      {username}
    </MenuToggle>
  )

  return (
    <>
      <Dropdown
        isOpen={isOpen}
        onOpenChange={setIsOpen}
        toggle={toggle}
        popperProps={{ placement: 'right-start', preventOverflow: true, enableFlip: false }}
      >
        <DropdownList>
          <DropdownItem key="profile" to={AppRoute.MyProfile.Root} onClick={handleProfileClick}>
            My Profile
          </DropdownItem>
          <DropdownItem key="logout" onClick={handleLogoutClick}>
            Logout
          </DropdownItem>
        </DropdownList>
      </Dropdown>
      {showTooltip && !isOpen && (
        <Tooltip aria="none" aria-live="off" triggerRef={userMenuRef} content="Account" position="right" />
      )}
    </>
  )
  /* v8 ignore stop */
}

export function AppDockedNav() {
  const location = useRouterState({ select: (s) => s.location.pathname })
  const { requestNavigation } = useUnsavedChanges()
  const { colorScheme } = useColorScheme()
  const brand = useBrand()
  const docsHomeUrl = useDocLink('home')
  const { isDockExpanded, isMobile, dockedToggleRef, onToggleDock, isNavGroupExpanded, onExpandNavGroup, onNavSelect } =
    useDockState()

  const filteredItems = useFilteredNavigationItems()
  const visibleItems = useMemo(() => filteredItems.filter((item) => !item.hidden), [filteredItems])
  const activeTopLevel = '/' + location.split('/')[1]

  const helpRef = useRef<HTMLButtonElement>(null)
  const navItemRefs = useMemo(() => createNavItemRefs(visibleItems), [visibleItems])
  const expandableRefs = useMemo(() => createExpandableRefs(visibleItems), [visibleItems])

  const showTooltips = !isDockExpanded

  /* v8 ignore start -- phantom branches from compiled JSX props, ternaries, and map callbacks */
  return (
    <CompassDockMain {...(isMobile && !isDockExpanded && { inert: true })}>
      <Masthead display={{ default: undefined }} id="docked-masthead" variant="docked">
        <MastheadMain>
          <MastheadToggle>
            <Button
              ref={dockedToggleRef}
              variant="plain"
              isHamburger
              onClick={onToggleDock}
              aria-label="Global navigation"
              isExpanded={isDockExpanded}
            />
          </MastheadToggle>
          <MastheadBrand>
            <MastheadLogo component={MastheadHomeLink} aria-label="Home" isCompact>
              <Brand src={brand.logoCollapsed} alt={brand.appTitle} data-testid="brand-logo" />
            </MastheadLogo>
            <MastheadLogo component={MastheadHomeLink} aria-label="Home">
              <Brand
                src={colorScheme === 'dark' ? brand.logoExpandedDark : brand.logoExpandedLight}
                alt={brand.appTitle}
                data-testid="brand-logo"
              />
            </MastheadLogo>
          </MastheadBrand>
        </MastheadMain>
        <Divider />
        <MastheadContent>
          <Toolbar id="docked-toolbar" isVertical>
            <ToolbarContent>
              <ToolbarItem>
                <Nav
                  onSelect={(event, selectedItem) => {
                    if (isModifiedClick(event)) return

                    event.preventDefault()
                    navigateToNavItem(selectedItem.itemId, selectedItem.to, visibleItems, requestNavigation)
                    onNavSelect()
                  }}
                  variant="docked"
                  aria-label="Main navigation"
                >
                  <NavList>
                    {visibleItems.flatMap((item) => {
                      const itemTopLevel = '/' + item.path.split('/')[1]
                      const isActive = itemTopLevel === activeTopLevel
                      const separator = item.separatorBefore ? (
                        <Divider key={`divider-${item.path}`} component="li" />
                      ) : null
                      if (hasDropdownChildren(item)) {
                        return [
                          separator,
                          <NavExpandableItem
                            key={item.path}
                            item={item}
                            isActive={isActive}
                            isExpanded={isNavGroupExpanded(getNavGroupId(item.path))}
                            isMobile={isMobile}
                            buttonRef={expandableRefs[item.path]}
                            location={location}
                            onExpand={(event, expanded) => onExpandNavGroup(event, getNavGroupId(item.path), expanded)}
                          />,
                        ]
                      }
                      return [
                        separator,
                        <NavItem
                          key={item.path}
                          id={`nav-${item.path.replaceAll('/', '-')}`}
                          itemId={item.path}
                          to={findFirstEnabledPath(item)}
                          component={RouterNavLink}
                          isActive={isActive}
                          icon={item.icon}
                          aria-label={item.label}
                          anchorRef={navItemRefs[item.path]}
                        >
                          {item.label}
                        </NavItem>,
                      ]
                    })}
                  </NavList>
                </Nav>
                {showTooltips &&
                  visibleItems.map((item) => (
                    <Tooltip
                      key={`tooltip-${item.path}`}
                      aria="none"
                      aria-live="off"
                      triggerRef={expandableRefs[item.path] ?? navItemRefs[item.path]}
                      content={item.label}
                      position="right"
                    />
                  ))}
              </ToolbarItem>
              <ToolbarGroup
                variant="action-group-plain"
                align={{ default: 'alignEnd' }}
                gap={{ default: 'gapNone', md: 'gapMd' }}
              >
                <ToolbarItem>
                  <ThemeMenu showTooltip={showTooltips} />
                </ToolbarItem>
                <ToolbarItem>
                  <Button
                    variant="plain"
                    isDocked
                    icon={<RhUiQuestionMarkCircleIcon />}
                    aria-label="Documentation (opens in a new tab)"
                    ref={helpRef}
                    onClick={() => openExternalDoc(docsHomeUrl)}
                  >
                    Documentation
                  </Button>
                </ToolbarItem>
                <ToolbarItem>
                  <UserMenuDropdown showTooltip={showTooltips} requestNavigation={requestNavigation} />
                </ToolbarItem>
              </ToolbarGroup>
            </ToolbarContent>
          </Toolbar>
        </MastheadContent>
        {showTooltips && (
          <Tooltip aria="none" aria-live="off" triggerRef={helpRef} content="Documentation" position="right" />
        )}
      </Masthead>
    </CompassDockMain>
  )
  /* v8 ignore stop */
}
