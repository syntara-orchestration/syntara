import { useMemo } from 'react'

import { SynCodeBlock } from '../../../../components/details/SynCodeBlock'
import { formatJsonForSearch, highlightTextLines } from '../../../../utils/highlightText'

export type InputJsonViewProps = {
  data: Record<string, unknown> | null
  searchTerm?: string
}

export function InputJsonView({ data, searchTerm = '' }: Readonly<InputJsonViewProps>) {
  const jsonText = useMemo(() => (data ? formatJsonForSearch(data) : ''), [data])
  const content = useMemo(() => highlightTextLines(jsonText, searchTerm), [jsonText, searchTerm])

  if (!data) {
    return null
  }

  return (
    <section aria-label="JSON input">
      <SynCodeBlock enableCopy enableExpand expandTitle="Input JSON" noMaxHeight copyContent={jsonText}>
        {content}
      </SynCodeBlock>
    </section>
  )
}
