import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { countTextMatches, formatMatchStatus, highlightText, highlightTextLines } from './highlightText'
import styles from './highlightText.module.css'

describe('highlightText', () => {
  it('returns original text when search term is empty', () => {
    const result = highlightText('Hello World', '')
    expect(result).toBe('Hello World')
  })

  it('returns original text when search term is only whitespace', () => {
    const result = highlightText('Hello World', '   ')
    expect(result).toBe('Hello World')
  })

  it('highlights single match case-insensitively', () => {
    const result = highlightText('Hello World', 'wor')
    const { container } = render(<>{result}</>)

    expect(container.textContent).toBe('Hello World')
    const mark = screen.getByText('Wor', { selector: 'mark' })
    expect(mark).toBeInTheDocument()
    expect(mark).toHaveTextContent('Wor')
  })

  it('highlights multiple matches', () => {
    const result = highlightText('foo bar foo baz', 'foo')
    const { container } = render(<>{result}</>)

    expect(container.textContent).toBe('foo bar foo baz')
    const marks = screen.getAllByText('foo', { selector: 'mark' })
    expect(marks).toHaveLength(2)
    expect(marks[0]).toHaveTextContent('foo')
    expect(marks[1]).toHaveTextContent('foo')
  })

  it('escapes regex special characters in search term', () => {
    const result = highlightText('Price: $100.00', '$100')
    const { container } = render(<>{result}</>)

    expect(container.textContent).toBe('Price: $100.00')
    const mark = screen.getByText('$100', { selector: 'mark' })
    expect(mark).toHaveTextContent('$100')
  })

  it('preserves text when no matches found', () => {
    const result = highlightText('Hello World', 'xyz')
    expect(result).toBe('Hello World')
  })

  it('uses highlight colors, dark text, and an underline', () => {
    const result = highlightText('Hello World', 'World')
    render(<>{result}</>)

    const mark = screen.getByText('World', { selector: 'mark' })
    expect(mark).toHaveClass(styles.match)
    expect(mark.getAttribute('style')).toBeNull()
  })
})

describe('countTextMatches', () => {
  it('returns 0 for an empty or whitespace term', () => {
    expect(countTextMatches('completed', '')).toBe(0)
    expect(countTextMatches('completed', '   ')).toBe(0)
  })

  it('counts case-insensitive literal matches, including regex characters', () => {
    expect(countTextMatches('completed COMPLETED', 'com')).toBe(2)
    expect(countTextMatches('Price: $100.00', '$100.')).toBe(1)
    expect(countTextMatches('nope', 'com')).toBe(0)
  })
})

describe('formatMatchStatus', () => {
  it('stays quiet until there is a query', () => {
    expect(formatMatchStatus('', 3)).toBeUndefined()
    expect(formatMatchStatus('   ', 0)).toBeUndefined()
  })

  it('reports a count or no matches', () => {
    expect(formatMatchStatus('com', 0)).toBe('No matches')
    expect(formatMatchStatus('com', 1)).toBe('1 match')
    expect(formatMatchStatus('com', 4)).toBe('4 matches')
  })
})

describe('highlightTextLines', () => {
  it('returns original text when search term is empty', () => {
    const text = 'line1\nline2\nline3'
    const result = highlightTextLines(text, '')
    expect(result).toBe(text)
  })

  it('highlights matches across multiple lines', () => {
    const text = 'apple\nbanana\napple pie'
    const result = highlightTextLines(text, 'apple')
    const { container } = render(<>{result}</>)

    expect(container.textContent).toBe('apple\nbanana\napple pie')
    const marks = screen.getAllByText('apple', { selector: 'mark' })
    expect(marks).toHaveLength(2)
    expect(marks[0]).toHaveTextContent('apple')
    expect(marks[1]).toHaveTextContent('apple')
  })

  it('preserves lines without matches', () => {
    const text = 'apple\nbanana\ncherry'
    const result = highlightTextLines(text, 'banana')
    const { container } = render(<>{result}</>)

    expect(container.textContent).toBe('apple\nbanana\ncherry')
    const marks = screen.getAllByText('banana', { selector: 'mark' })
    expect(marks).toHaveLength(1)
    expect(marks[0]).toHaveTextContent('banana')
  })

  it('works with JSON formatted text', () => {
    const json = '{\n  "name": "test",\n  "value": 123\n}'
    const result = highlightTextLines(json, 'name')
    const { container } = render(<>{result}</>)

    expect(container.textContent).toBe(json)
    const mark = screen.getByText('name', { selector: 'mark' })
    expect(mark).toHaveTextContent('name')
  })

  it('preserves newline characters when highlighting', () => {
    const text = 'line1\nline2\nline3'
    const result = highlightTextLines(text, 'line')
    const { container } = render(<>{result}</>)

    // When rendering in DOM, newlines are preserved in textContent
    expect(container.textContent).toBe(text)
    const marks = screen.getAllByText('line', { selector: 'mark' })
    expect(marks).toHaveLength(3)
  })
})
