import { Alert, Content, StackItem } from '@patternfly/react-core'

import {
  RESPONDER_ALERT_TITLE,
  RESPONDER_STATUS_UNVERIFIED_TITLE,
} from './formPromptResponderConstants'
import type { ResponderPanelStatus } from './ResponderEligibilityPanelStatus'
import stepFormStyles from './shared/stepFormStyles.module.css'

export function ResponderEligibilityPanelAlerts({ status }: Readonly<{ status: ResponderPanelStatus }>) {
  return (
    <>
      {status.alertBody && (
        <StackItem>
          <Alert variant="warning" isInline title={RESPONDER_ALERT_TITLE} className={stepFormStyles.compactAlert}>
            <Content component="p">{status.alertBody}</Content>
          </Alert>
        </StackItem>
      )}
      {status.verificationNote && (
        <StackItem>
          <Alert
            variant="info"
            isInline
            isPlain
            title={RESPONDER_STATUS_UNVERIFIED_TITLE}
            className={stepFormStyles.compactAlert}
          >
            <Content component="p">{status.verificationNote}</Content>
          </Alert>
        </StackItem>
      )}
    </>
  )
}
