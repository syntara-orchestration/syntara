import {
  Bullseye,
  Button,
  Content,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  Spinner,
  Stack,
  StackItem,
  Truncate,
} from '@patternfly/react-core'
import { Tbody, Td, Th, Thead, Tr } from '@patternfly/react-table'
import { useState, type ReactNode } from 'react'

import { ExecutionTimestamp } from '../../components/table/ExecutionTimestamp'
import { LinkCell } from '../../components/table/LinkCell'
import { SynScrollableTableContainer, type TableFooterProps } from '../../components/table/SynScrollableTableContainer'
import { toDisplayDate } from '../../utils/dateUtils'

import { useWorkflowUsedBy, type ReferencingParent } from './useWorkflowUsedBy'
import styles from './WorkflowUsedByModal.module.css'

type WorkflowUsedByModalProps = Readonly<{
  isOpen: boolean
  onClose: () => void
  workflowId: string | undefined
  /** Optional: restrict to parents invoking these child Subworkflow Trigger nodes. */
  triggerNodeIds?: string[]
}>

/** Default page size; keeps the modal compact even with large counts. */
const DEFAULT_PAGE_SIZE = 10

/**
 * Label for a parent's "Published version" cell: the saved version name, else the publication
 * date/time, else "Version N". Mirrors the Version History panel's label precedence so the two
 * surfaces read consistently.
 */
function publishedVersionLabel(parent: ReferencingParent): ReactNode {
  if (parent.published_version_name) {
    return <Truncate content={parent.published_version_name} />
  }
  if (parent.published_version_published_at) {
    const publishedAt = toDisplayDate(parent.published_version_published_at)
    if (publishedAt) {
      // ExecutionTimestamp renders the shared PatternFly Timestamp INLINE; unlike DateCell (which
      // wraps in a <p>) it is valid inside the version LinkCell's anchor while keeping one date format.
      return <ExecutionTimestamp dateString={parent.published_version_published_at} />
    }
  }
  if (parent.published_version_number != null) {
    return `Version ${parent.published_version_number}`
  }
  return '-'
}

function parentRow(parent: ReferencingParent): ReactNode {
  return (
    <Tr key={parent.id}>
      <Td dataLabel="Workflow">
        <LinkCell href={`/workflow-builder/${parent.id}`}>
          <Truncate content={parent.name} />
        </LinkCell>
      </Td>
      <Td dataLabel="Published version">
        {parent.published_version_number != null ? (
          <LinkCell href={`/workflow-builder/${parent.id}?version=${String(parent.published_version_number)}`}>
            {publishedVersionLabel(parent)}
          </LinkCell>
        ) : (
          publishedVersionLabel(parent)
        )}
      </Td>
    </Tr>
  )
}

/**
 * Drill-down for the Used-By summary: a compact, paginated table of the published workflows that
 * use this workflow as a sub-workflow, each with a clickable name and a link to its exact published
 * version. ``referencing_parent_count`` is the unfiltered cross-project total shown in the summary
 * line; ``visibleCount`` (the same total restricted to the caller's visible projects) is the
 * pagination total, so the footer reads "1 - N of <visible>". Parents in projects the caller cannot
 * access are not listed, which the summary line states plainly.
 */
export function WorkflowUsedByModal({ isOpen, onClose, workflowId, triggerNodeIds }: WorkflowUsedByModalProps) {
  const [cursor, setCursor] = useState<string | undefined>(undefined)
  const [page, setPage] = useState(1)
  const [perPage, setPerPage] = useState(DEFAULT_PAGE_SIZE)

  const { totalCount, visibleCount, referencingParents, next, prev, isLoading, isFetching, isError } =
    useWorkflowUsedBy(workflowId, { enabled: isOpen, cursor, triggerNodeIds, limit: perPage, keepPreviousData: true })

  const resetPaging = () => {
    setCursor(undefined)
    setPage(1)
  }

  const handleClose = () => {
    resetPaging()
    setPerPage(DEFAULT_PAGE_SIZE)
    onClose()
  }

  // Cursor-based footer: PatternFly renders "1 - N of <visibleCount>" from the known total, while
  // next/prev step the opaque cursors. Changing the page size invalidates cursors, so reset to the
  // first page.
  const footer: TableFooterProps = {
    page,
    perPage,
    total: visibleCount,
    hasNext: !!next,
    // Ignore pager clicks while a page is in flight: next/prev still reflect the on-screen page, so
    // a rapid second click would re-use the same cursor (same query key, no refetch) while advancing
    // the page counter, leaving the page label off by one. The controls stay mounted (not unmounted),
    // so keyboard focus on the pager is preserved.
    onPrev: () => {
      if (isFetching) return
      setCursor(prev ?? undefined)
      setPage((p) => Math.max(1, p - 1))
    },
    onNext: () => {
      if (isFetching) return
      setCursor(next ?? undefined)
      setPage((p) => p + 1)
    },
    onPerPageChange: (newPerPage) => {
      setPerPage(newPerPage)
      resetPaging()
    },
  }

  let body: ReactNode
  if (isLoading) {
    // First load only: there is no data or structure to keep mounted yet.
    body = (
      <Bullseye>
        <Spinner size="md" aria-label="Loading workflows" />
      </Bullseye>
    )
  } else if (isError) {
    body = <Content component="p">Unable to load the list of workflows right now.</Content>
  } else {
    // Keep the table and pager mounted across page changes. While a new page is fetching we show a
    // spinner in the rows area (not a full-modal spinner), so the column headers and the pagination
    // footer stay in place and keyboard focus on the pager is preserved.
    const hasRows = referencingParents.length > 0
    body = (
      <Stack hasGutter>
        <StackItem>
          <Content component="p">
            {totalCount} published {totalCount === 1 ? 'workflow uses' : 'workflows use'} this workflow as a
            sub-workflow. Only workflows you have permission to view are listed.
          </Content>
        </StackItem>
        {hasRows || isFetching ? (
          <StackItem>
            {/* A definite, viewport-aware height (see the CSS module) bounds the table so its own scroll
                region handles the rows and the PaginationFooter stays pinned and visible -- even at short
                window heights, where a flex/max-height wrapper would let the pager clip out of view. */}
            <Stack className={styles.tableWrap}>
              <SynScrollableTableContainer
                caption="Published workflows that use this workflow"
                variant="compact"
                footer={footer}
              >
                <Thead>
                  <Tr>
                    <Th>Workflow</Th>
                    <Th>Published version</Th>
                  </Tr>
                </Thead>
                <Tbody aria-busy={isFetching}>
                  {isFetching ? (
                    <Tr>
                      <Td colSpan={2}>
                        <Bullseye>
                          <Spinner size="md" aria-label="Loading workflows" />
                        </Bullseye>
                      </Td>
                    </Tr>
                  ) : (
                    referencingParents.map((parent) => parentRow(parent))
                  )}
                </Tbody>
              </SynScrollableTableContainer>
            </Stack>
          </StackItem>
        ) : (
          <StackItem>
            <Content component="p">No workflows you can access use this workflow.</Content>
          </StackItem>
        )}
      </Stack>
    )
  }

  return (
    <Modal isOpen={isOpen} onClose={handleClose} variant="medium" aria-label="Workflows that use this workflow">
      <ModalHeader title="Used by published workflows" />
      <ModalBody>{body}</ModalBody>
      <ModalFooter>
        <Button variant="link" onClick={handleClose}>
          Close
        </Button>
      </ModalFooter>
    </Modal>
  )
}
