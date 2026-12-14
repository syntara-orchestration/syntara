import { useMemo } from 'react'

import { SynCodeBlock } from '../../../../components/details/SynCodeBlock'
import { formatJsonForSearch, highlightTextLines } from '../../../../utils/highlightText'

export type OutputJsonViewProps = {
  data: Record<string, unknown> | null
  searchTerm?: string
}

export function OutputJsonView({ data, searchTerm = '' }: Readonly<OutputJsonViewProps>) {
  const jsonText = useMemo(() => (data ? formatJsonForSearch(data) : ''), [data])
  const content = useMemo(() => highlightTextLines(jsonText, searchTerm), [jsonText, searchTerm])

  if (!data) {
    return null
  }

  return (
    <SynCodeBlock enableCopy enableExpand expandTitle="Output JSON" noMaxHeight copyContent={jsonText}>
      {content}
    </SynCodeBlock>
  )
}
