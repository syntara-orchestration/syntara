import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { axe } from 'vitest-axe'

import type { DateComponentName } from '../../forms/dateFieldUtils'
import { FormFieldError } from '../FormFieldError'

import { FormDateValueInputs } from './FormDateValueInputs'

describe('FormDateValueInputs', () => {
  it('renders date input when date is included', () => {
    render(
      <FormDateValueInputs
        included={['date']}
        value={null}
        onChange={vi.fn()}
        idPrefix="test"
        dateAriaLabel="Due date"
      />
    )

    expect(screen.getByRole('textbox', { name: 'Due date' })).toHaveAttribute('placeholder', 'MM/DD/YYYY')
  })

  it('has no accessibility violations for date and time', async () => {
    const { container } = render(
      <FormDateValueInputs
        included={['date', 'time']}
        value={{ date: '2026-03-15', time: '14:30' }}
        onChange={vi.fn()}
        idPrefix="test"
        dateAriaLabel="Due date"
        timeAriaLabel="Due time"
      />
    )

    expect(await axe(container)).toHaveNoViolations()
  })

  it.each(['date', 'time', 'timezone'] as const)(
    'marks only the %s input invalid when that component failed validation',
    async (invalidComponent: DateComponentName) => {
      const { container } = render(
        <>
          <FormDateValueInputs
            included={['date', 'time', 'timezone']}
            value={{ date: '2026-03-15', time: '14:30', timezone: 'America/New_York' }}
            onChange={vi.fn()}
            idPrefix="test"
            invalidComponents={[invalidComponent]}
            describedBy="date-error"
            dateAriaLabel="Due date"
            timeAriaLabel="Due time"
            timezoneAriaLabel="Due time zone"
          />
          <FormFieldError id="date-error" message="Complete the highlighted date component." />
        </>
      )

      const inputs: Record<DateComponentName, HTMLElement> = {
        date: screen.getByRole('textbox', { name: 'Due date' }),
        time: screen.getByRole('textbox', { name: 'Due time' }),
        timezone: screen.getByRole('textbox', { name: 'Due time zone' }),
      }

      for (const component of ['date', 'time', 'timezone'] as const) {
        const input = inputs[component]
        if (component === invalidComponent) {
          expect(input).toHaveAttribute('aria-invalid', 'true')
        } else {
          expect(input).not.toHaveAttribute('aria-invalid', 'true')
        }
        expect(input).toHaveAttribute('aria-describedby', 'date-error')
      }

      expect(await axe(container)).toHaveNoViolations()
    }
  )

  it('marks multiple invalid components without marking the valid time input', () => {
    render(
      <FormDateValueInputs
        included={['date', 'time', 'timezone']}
        value={{ time: '14:30' }}
        onChange={vi.fn()}
        idPrefix="test"
        invalidComponents={['date', 'timezone']}
        dateAriaLabel="Due date"
        timeAriaLabel="Due time"
        timezoneAriaLabel="Due time zone"
      />
    )

    expect(screen.getByRole('textbox', { name: 'Due date' })).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByRole('textbox', { name: 'Due time' })).not.toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByRole('textbox', { name: 'Due time zone' })).toHaveAttribute('aria-invalid', 'true')
  })

  it('keeps the legacy validated error state for all included components', () => {
    render(
      <FormDateValueInputs
        included={['date', 'time', 'timezone']}
        value={null}
        onChange={vi.fn()}
        idPrefix="test"
        validated="error"
        dateAriaLabel="Due date"
        timeAriaLabel="Due time"
        timezoneAriaLabel="Due time zone"
      />
    )

    expect(screen.getByRole('textbox', { name: 'Due date' })).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByRole('textbox', { name: 'Due time' })).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByRole('textbox', { name: 'Due time zone' })).toHaveAttribute('aria-invalid', 'true')
  })

  it('removes a cleared time while preserving the other components', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()

    render(
      <FormDateValueInputs
        included={['date', 'time', 'timezone']}
        value={{ date: '2026-03-15', time: '14:30', timezone: 'America/New_York' }}
        onChange={onChange}
        idPrefix="test"
        dateAriaLabel="Due date"
        timeAriaLabel="Due time"
      />
    )

    await user.clear(screen.getByRole('textbox', { name: 'Due time' }))

    expect(onChange).toHaveBeenCalledWith({ date: '2026-03-15', timezone: 'America/New_York' })
  })
})
