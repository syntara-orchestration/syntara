import type { ReactNode } from 'react'

import styles from './highlightText.module.css'

/**
 * Pretty-printed JSON used for find-in-JSON highlights, counts, and clipboard text.
 * Callers must share this formatting so a count matches the marks on screen.
 */
export function formatJsonForSearch(data: object): string {
  return JSON.stringify(data, null, 2)
}

/**
 * Counts non-overlapping, case-insensitive literal matches.
 * Returns 0 when the term is empty or whitespace.
 */
export function countTextMatches(text: string, searchTerm: string): number {
  if (!searchTerm.trim()) return 0
  return text.match(new RegExp(escapeRegExp(searchTerm), 'gi'))?.length ?? 0
}

/** Counts matches in formatted JSON. Null and undefined payloads contribute nothing. */
export function countJsonMatches(data: object | null | undefined, searchTerm: string): number {
  if (!data || !searchTerm.trim()) return 0
  return countTextMatches(formatJsonForSearch(data), searchTerm)
}

/** Visible find status. Undefined when the query is empty so the field stays quiet. */
export function formatMatchStatus(searchTerm: string, count: number): string | undefined {
  if (!searchTerm.trim()) return undefined
  if (count === 0) return 'No matches'
  if (count === 1) return '1 match'
  return `${String(count)} matches`
}

/**
 * Highlights matching text within a string by wrapping matches in <mark> elements.
 * Case-insensitive matching. Returns the original text if no search term provided.
 *
 * @param text - The text to search within
 * @param searchTerm - The term to highlight (case-insensitive)
 * @returns React nodes with highlighted matches, or the original text
 *
 * @example
 * highlightText('Hello World', 'wor') // => ['Hello ', <mark>Wor</mark>, 'ld']
 * highlightText('No match', '') // => 'No match'
 */
export function highlightText(text: string, searchTerm: string): ReactNode {
  if (!searchTerm.trim()) {
    return text
  }

  const regex = new RegExp(`(${escapeRegExp(searchTerm)})`, 'gi')
  const parts = text.split(regex)

  // If no match found, regex split returns array with single element
  if (parts.length === 1) {
    return text
  }

  return parts.map((part, index) => {
    // Even indices are non-matching text, odd indices are matches (due to capturing group)
    if (index % 2 === 1) {
      return (
        <mark
          // Using part content + index for key since parts can repeat
          // eslint-disable-next-line react/no-array-index-key -- matched parts can repeat, so the key pairs content with index
          key={`match-${part.slice(0, 10)}-${index}`}
          className={styles.match}
        >
          {part}
        </mark>
      )
    }
    return part
  })
}

/**
 * Highlights matching text in each line of a multi-line string.
 * Lines without matches are still included (not filtered out).
 *
 * @param text - Multi-line text (e.g., JSON string)
 * @param searchTerm - The term to highlight
 * @returns React node with highlights applied, preserving line breaks
 */
export function highlightTextLines(text: string, searchTerm: string): ReactNode {
  if (!searchTerm.trim()) {
    return text
  }

  const lines = text.split('\n')

  return lines.map((line, index) => {
    const highlighted = highlightText(line, searchTerm)

    // Add line breaks between lines (except after the last line)
    return (
      // Using line content + index for key since lines can repeat
      // eslint-disable-next-line react/no-array-index-key -- lines can repeat, so the key pairs content with index
      <span key={`line-${index}-${line.slice(0, 20)}`}>
        {highlighted}
        {index < lines.length - 1 && '\n'}
      </span>
    )
  })
}

/**
 * Escapes special regex characters in a string to use as a literal pattern.
 */
function escapeRegExp(str: string): string {
  return str.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
