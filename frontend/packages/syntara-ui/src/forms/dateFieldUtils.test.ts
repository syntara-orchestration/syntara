import { describe, expect, it } from 'vitest'

import {
  getInvalidDateComponents,
  isDateFieldDateAndTimezoneWithoutTime,
  isSoleIncludedDateComponent,
  isSupportedRfc3339DateFieldCombination,
  isUnsupportedRfc3339DateFieldCombination,
  normalizeDateDefaultForIncludes,
  nextDateIncludes,
  prepareFormDefinitionForCommit,
} from './dateFieldUtils'
import { safeParseFormDefinition } from './formDefinitionSchema'
import { FormFieldTypeEnum } from './formFieldTypeEnum'

describe('dateFieldUtils', () => {
  it('recognizes RFC 3339 include combinations', () => {
    expect(isSupportedRfc3339DateFieldCombination({ date: true, time: false, timezone: false })).toBe(true)
    expect(isSupportedRfc3339DateFieldCombination({ date: false, time: true, timezone: true })).toBe(true)
    expect(isSupportedRfc3339DateFieldCombination({ date: true, time: true, timezone: false })).toBe(false)
    expect(
      isUnsupportedRfc3339DateFieldCombination({
        type: FormFieldTypeEnum.DATE,
        value_name: 'due',
        label: 'Due',
        include_date: true,
        include_time: true,
        include_timezone: false,
      })
    ).toBe(true)
  })

  it('marks only missing included components when a date field is incomplete', () => {
    expect(getInvalidDateComponents(true, { time: '14:30' }, ['date', 'time', 'timezone'])).toEqual([
      'date',
      'timezone',
    ])
  })

  it('marks a missing time without marking the completed timezone', () => {
    expect(getInvalidDateComponents(true, { timezone: 'America/New_York' }, ['time', 'timezone'])).toEqual(['time'])
  })

  it('marks a missing timezone without marking the completed time', () => {
    expect(getInvalidDateComponents(true, { time: '14:30' }, ['time', 'timezone'])).toEqual(['timezone'])
  })

  it('marks a missing date component', () => {
    expect(getInvalidDateComponents(true, {}, ['date'])).toEqual(['date'])
  })

  it('marks only malformed included components', () => {
    expect(
      getInvalidDateComponents(true, { date: 'not-a-date', time: '14:30', timezone: 'Mars/Olympus' }, [
        'date',
        'time',
        'timezone',
      ])
    ).toEqual(['date', 'timezone'])
  })

  it('marks a malformed component and blank included components together', () => {
    expect(
      getInvalidDateComponents(true, { date: '2026-02-31', time: '', timezone: null }, ['date', 'time', 'timezone'])
    ).toEqual(['date', 'time', 'timezone'])
  })

  it('marks all included components when an error has no invalid component value', () => {
    expect(
      getInvalidDateComponents(true, { date: '2026-02-28', time: '14:30', timezone: 'America/New_York' }, [
        'date',
        'time',
        'timezone',
      ])
    ).toEqual(['date', 'time', 'timezone'])
  })

  it('does not mark date components when the field has no error', () => {
    expect(getInvalidDateComponents(false, {}, ['date', 'time', 'timezone'])).toEqual([])
  })

  it('detects date and timezone without time', () => {
    expect(
      isDateFieldDateAndTimezoneWithoutTime({
        type: FormFieldTypeEnum.DATE,
        value_name: 'due',
        label: 'Due',
        include_date: true,
        include_timezone: true,
        include_time: false,
      })
    ).toBe(true)
    expect(
      isDateFieldDateAndTimezoneWithoutTime({
        type: FormFieldTypeEnum.DATE,
        value_name: 'due',
        label: 'Due',
        include_date: true,
        include_timezone: true,
        include_time: true,
      })
    ).toBe(false)
  })

  it('marks the sole included component as locked', () => {
    const onlyDate = { date: true, time: false, timezone: false }
    expect(isSoleIncludedDateComponent(onlyDate, 'date')).toBe(true)
    expect(isSoleIncludedDateComponent(onlyDate, 'time')).toBe(false)
    expect(isSoleIncludedDateComponent({ date: true, time: false, timezone: true }, 'date')).toBe(false)
  })

  it('clears incomplete defaults when new components are included', () => {
    expect(
      normalizeDateDefaultForIncludes({ date: '2026-01-02' }, { date: true, time: true, timezone: true })
    ).toBeNull()
  })

  it('toggles time without changing timezone', () => {
    expect(nextDateIncludes({ date: true, time: false, timezone: false }, 'time', true)).toEqual({
      date: true,
      time: true,
      timezone: false,
    })
  })

  it('toggles timezone without changing time', () => {
    expect(nextDateIncludes({ date: true, time: true, timezone: false }, 'timezone', true)).toEqual({
      date: true,
      time: true,
      timezone: true,
    })
    expect(nextDateIncludes({ date: true, time: true, timezone: true }, 'timezone', false)).toEqual({
      date: true,
      time: true,
      timezone: false,
    })
  })

  it('prepareFormDefinitionForCommit preserves include flags without coercing unsupported combinations', () => {
    const prepared = prepareFormDefinitionForCommit({
      fields: [
        {
          type: FormFieldTypeEnum.DATE,
          value_name: 'due',
          label: 'Due',
          include_date: true,
          include_time: true,
          include_timezone: false,
        },
      ],
    })
    expect(safeParseFormDefinition(prepared).success).toBe(false)
    const field = prepared.fields[0]
    expect(field.type).toBe('date')
    if (field.type === 'date') {
      expect(field.include_timezone).toBe(false)
    }
  })
})
