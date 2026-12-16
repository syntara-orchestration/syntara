import { Flex, FlexItem } from '@patternfly/react-core'

import { SynLabel } from '../../../components/labels/SynLabel'
import { formatMatchStatus } from '../../../utils/highlightText'

type PanelSectionToggleLabelProps = {
  title: string
  searchTerm: string
  matchCount: number
}

/** Expandable section toggle with a compact match-count SynLabel when search is active. */
export function PanelSectionToggleLabel({ title, searchTerm, matchCount }: Readonly<PanelSectionToggleLabelProps>) {
  const status = formatMatchStatus(searchTerm, matchCount)
  if (!status) {
    return <span>{title}</span>
  }

  return (
    <Flex alignItems={{ default: 'alignItemsCenter' }} gap={{ default: 'gapSm' }} component="span">
      <FlexItem component="span">{title}</FlexItem>
      <FlexItem component="span">
        <SynLabel color="grey">{status}</SynLabel>
      </FlexItem>
    </Flex>
  )
}
