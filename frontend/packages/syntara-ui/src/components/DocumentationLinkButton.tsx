import { Button } from '@patternfly/react-core'
import { RhUiExternalLinkIcon } from '@patternfly/react-icons'

export function DocumentationLinkButton({ href, isInline = false }: Readonly<{ href: string; isInline?: boolean }>) {
  return (
    <Button
      variant="link"
      isInline={isInline}
      icon={<RhUiExternalLinkIcon />}
      iconPosition="end"
      component="a"
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      aria-label="Documentation (opens in a new tab)"
    >
      Documentation
    </Button>
  )
}
