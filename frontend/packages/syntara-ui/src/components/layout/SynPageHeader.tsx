import {
  CompassMainHeader,
  Flex,
  FlexItem,
  Stack,
  StackItem,
  Title,
  TitleSizes,
  Tooltip,
  type TitleProps,
} from '@patternfly/react-core'
import { RhUiInformationIcon } from '@patternfly/react-icons'
import { type ReactNode, use } from 'react'

import { SynButton } from '../SynButton'

import { SynPageBreadcrumbs, type AppBreadcrumbItem } from './SynPageBreadcrumbs'
import { SynPageCompactContext } from './SynPageCompactContext'
import styles from './SynPageHeader.module.css'

export type { AppBreadcrumbItem }

function isRenderableSlot(value: ReactNode): boolean {
  return value != null && value !== false
}

export type SynPageHeaderProps = Readonly<{
  /** Primary page heading text (rendered as an `h1` unless `titleSlot` is set). */
  title: string
  /** External documentation URL rendered as an icon link next to the title. */
  docLink?: string
  breadcrumbs?: readonly AppBreadcrumbItem[]
  /**
   * Header toolbar actions (right-aligned in the compass header). Do not add a leading spacer; the layout supplies one.
   *
   * **Button order:** The primary action must always be the **last** (rightmost) element.
   * Place secondary buttons and other controls (switches, kebab menus) to its left.
   * This is the opposite of modals and full-page forms, where the primary button is leftmost.
   *
   * @example
   * // Correct: link cancel left, primary rightmost
   * toolbar={<><SynButton variant="link">Cancel</SynButton><SynButton variant="primary">Save</SynButton></>}
   */
  toolbar?: ReactNode
  /** Optional content before the default title (e.g. provider icon). Ignored when `titleSlot` is set. */
  titleLeading?: ReactNode
  /**
   * Optional content after the default title (badges, status, metadata), before the doc link.
   * Ignored when `titleSlot` is set.
   */
  titleAddons?: ReactNode
  /** Optional project selector after the title row. Ignored when `titleSlot` is set. */
  projectSelector?: ReactNode
  /**
   * Replaces the composed title row (including the default `Title`). Use when the header cannot be
   * expressed as plain text plus optional leading/addons (e.g. editable workflow name in the builder).
   */
  titleSlot?: ReactNode
  /** Extra props for the default PatternFly `Title` (`headingLevel` is always `h1`). */
  titleProps?: Readonly<Pick<TitleProps, 'size' | 'className'>>
  /** Opt out of compact header chrome when rendered outside a compact `SynPage` (Storybook baseline). */
  spaciousPageChrome?: boolean
}>

export function DocLinkButton({ href, compact }: Readonly<{ href: string; compact?: boolean }>) {
  return (
    <Tooltip content="View documentation">
      <SynButton
        variant="plain"
        component="a"
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        aria-label="View documentation (opens in a new tab)"
        icon={<RhUiInformationIcon />}
        size={compact ? 'sm' : 'default'}
      />
    </Tooltip>
  )
}

function renderTitleRegion(props: SynPageHeaderProps, compact: boolean): ReactNode {
  if (isRenderableSlot(props.titleSlot)) {
    return props.titleSlot
  }

  const { title, docLink, titleLeading, titleAddons, projectSelector, titleProps } = props
  const resolvedTitleProps = compact ? { size: TitleSizes.xl, ...titleProps } : titleProps
  const titleRowGap = compact ? 'gapSm' : 'gapMd'

  const useCompositeRow =
    isRenderableSlot(titleLeading) ||
    isRenderableSlot(titleAddons) ||
    isRenderableSlot(projectSelector) ||
    docLink !== undefined

  if (!useCompositeRow) {
    return (
      <Title headingLevel="h1" {...resolvedTitleProps}>
        {title}
      </Title>
    )
  }

  return (
    <Flex alignItems={{ default: 'alignItemsCenter' }} gap={{ default: titleRowGap }} flexWrap={{ default: 'wrap' }}>
      {isRenderableSlot(titleLeading) && (
        <FlexItem style={{ display: 'flex', alignItems: 'center' }}>{titleLeading}</FlexItem>
      )}
      <FlexItem>
        <Title headingLevel="h1" {...resolvedTitleProps}>
          {title}
        </Title>
      </FlexItem>
      {isRenderableSlot(titleAddons) ? titleAddons : null}
      {docLink !== undefined && (
        <FlexItem>
          <DocLinkButton href={docLink} compact={compact} />
        </FlexItem>
      )}
      {isRenderableSlot(projectSelector) && <FlexItem>{projectSelector}</FlexItem>}
    </Flex>
  )
}

export function SynPageHeader(props: SynPageHeaderProps) {
  const inheritedCompact = use(SynPageCompactContext)
  const compact = props.spaciousPageChrome === true ? false : inheritedCompact
  const titleRegion = renderTitleRegion(props, compact)
  const headerClass = [styles.header, compact ? styles.compactHeader : undefined].filter(Boolean).join(' ')

  const crumbs = props.breadcrumbs
  const showCrumbs = crumbs !== undefined && crumbs.length >= 2
  const titleForCompass = showCrumbs ? (
    <Stack hasGutter={!compact} className={compact ? styles.compactBreadcrumbStack : undefined}>
      <StackItem>
        <SynPageBreadcrumbs items={crumbs} />
      </StackItem>
      <StackItem>{titleRegion}</StackItem>
    </Stack>
  ) : (
    titleRegion
  )

  const toolbarGap = compact ? 'gapSm' : 'gapMd'

  const panelProps = compact
    ? {
        isGlass: true,
        className: styles.compactHeaderPanel,
      }
    : { isGlass: true }

  return (
    <CompassMainHeader
      data-testid="page-header"
      className={headerClass}
      panelProps={panelProps}
      title={titleForCompass}
      toolbar={
        isRenderableSlot(props.toolbar) ? (
          <Flex
            alignItems={{ default: 'alignItemsCenter' }}
            gap={{ default: toolbarGap }}
            flexWrap={{ default: 'nowrap' }}
          >
            <FlexItem grow={{ default: 'grow' }} />
            {props.toolbar}
          </Flex>
        ) : undefined
      }
    />
  )
}
