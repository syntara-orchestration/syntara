import { RhUiEditIcon } from '@patternfly/react-icons'
import type { ReactNode } from 'react'

import { SynLink } from './SynLink'

type SynDetailEditLinkProps = {
  to: string
  children: ReactNode
  isAriaDisabled?: boolean
  icon?: ReactNode
}

/** Primary-pattern edit control on detail pages: PatternFly button styled anchor to an edit route. */
export function SynDetailEditLink({
  to,
  children,
  isAriaDisabled = false,
  icon = <RhUiEditIcon />,
}: Readonly<SynDetailEditLinkProps>) {
  return (
    <SynLink to={to} variant="primary" icon={icon} isAriaDisabled={isAriaDisabled}>
      {children}
    </SynLink>
  )
}
