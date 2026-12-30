import type { WorkflowAPI } from '@syntara/contracts'
import { describe, expect, it } from 'vitest'

import {
  buildKafkaPublishDraft,
  buildKafkaPublishParameters,
  kafkaPublishFormSchema,
  kafkaPublishInitialFields,
  kafkaPublishParametersSchema,
} from './kafkaPublishFormSchema'

const valid = {
  name: 'Publish result',
  integration_id: '11111111-1111-4111-8111-111111111111',
  credential_id: '22222222-2222-4222-8222-222222222222',
  connection_ready: true,
  topic: 'automation.outcomes',
  payload: 'null',
  key: { encoding: 'null', value: '' },
  headers_mode: 'entries',
  headers: [],
  headers_template: '',
  settings: {},
}

const cloudEvents = {
  ...valid,
  cloudevents_mode: true,
  ce_type: 'com.example.order.completed',
  ce_source: '/workflows/orders',
}

describe('Kafka Publish CloudEvents configuration', () => {
  it('preserves mode, fields, payload, key and headers through save and reopen', () => {
    const input = {
      ...cloudEvents,
      payload: '{"order_id":"order-123"}',
      key: { encoding: 'utf-8', value: 'order-123' },
      headers: [{ name: 'correlation-id', encoding: 'utf-8', value: 'request-123' }],
    }
    const parameters = buildKafkaPublishParameters(kafkaPublishFormSchema.parse(input))
    const reopened = kafkaPublishFormSchema.parse({ ...valid, ...kafkaPublishInitialFields(parameters) })

    expect(parameters).toMatchObject({
      cloudevents_mode: true,
      ce_type: cloudEvents.ce_type,
      ce_source: cloudEvents.ce_source,
      payload: { order_id: 'order-123' },
      key: { encoding: 'utf-8', value: 'order-123' },
      headers: [{ name: 'correlation-id', value: { encoding: 'utf-8', value: 'request-123' } }],
    })
    expect(buildKafkaPublishParameters(reopened)).toStrictEqual(parameters)
    expect(kafkaPublishParametersSchema.safeParse(parameters).success).toBe(true)
  })

  it('omits CloudEvents parameters when disabled, even with retained editor values', () => {
    const parameters = buildKafkaPublishParameters(
      kafkaPublishFormSchema.parse({ ...cloudEvents, cloudevents_mode: false })
    )

    expect(parameters).not.toHaveProperty('cloudevents_mode')
    expect(parameters).not.toHaveProperty('ce_type')
    expect(parameters).not.toHaveProperty('ce_source')
  })

  it.each([
    ['ce_type', '', 'Enter a non-empty event type without control characters'],
    ['ce_type', 'invalid\nevent', 'Enter a non-empty event type without control characters'],
    ['ce_type', 'invalid\ufdd0event', 'Enter a non-empty event type without control characters'],
    ['ce_source', '', 'Enter an event source URI-reference or template'],
    ['ce_source', 'not a URI', 'Enter an event source URI-reference or template'],
    ['ce_source', '/bad%escape', 'Enter an event source URI-reference or template'],
  ])('validates %s with value %s', (field, value, message) => {
    const result = kafkaPublishFormSchema.safeParse({ ...cloudEvents, [field]: value })

    expect(result.success).toBe(false)
    if (!result.success) expect(result.error.issues).toContainEqual(expect.objectContaining({ path: [field], message }))
  })

  it('accepts type, source and whole-list header templates', () => {
    const input = {
      ...cloudEvents,
      ce_type: '${trigger.event_type}',
      ce_source: '/workflows/${trigger.source}',
      headers_mode: 'template',
      headers_template: '${trigger.headers}',
    }

    expect(kafkaPublishFormSchema.safeParse(input).success).toBe(true)
  })

  it.each(['CE_ID', 'content-type', 'ce_data', 'ce_Tenant', 'ce_bad_name'])(
    'rejects conflicting or invalid CloudEvents header %s',
    (name) => {
      const result = kafkaPublishFormSchema.safeParse({
        ...cloudEvents,
        headers: [{ name, encoding: 'utf-8', value: 'value' }],
      })

      expect(result.success).toBe(false)
      if (!result.success)
        expect(result.error.issues).toContainEqual(expect.objectContaining({ path: ['headers', 0, 'name'] }))
    }
  )

  it.each([
    { name: 'ce_tenant', encoding: 'null', value: '' },
    { name: 'ce_tenant', encoding: 'base64', value: '/w==' },
    { name: 'ce_tenant', encoding: 'base64', value: 'Cg==' },
  ])('rejects null or non-text attribute values: %o', (entry) => {
    const result = kafkaPublishFormSchema.safeParse({ ...cloudEvents, headers: [entry] })

    expect(result.success).toBe(false)
    if (!result.success)
      expect(result.error.issues).toContainEqual(
        expect.objectContaining({ path: ['headers', 0, entry.encoding === 'null' ? 'encoding' : 'value'] })
      )
  })

  it('accepts decoded UTF-8 attribute text and ordinary binary/null/duplicate headers', () => {
    const result = kafkaPublishFormSchema.safeParse({
      ...cloudEvents,
      headers: [
        { name: 'ce_tenant', encoding: 'base64', value: 'Y2Fmw6k=' },
        { name: 'x', encoding: 'null', value: '' },
        { name: 'x', encoding: 'base64', value: '/w==' },
      ],
    })

    expect(result.success).toBe(true)
  })

  describe.each(['utf-8', 'base64'] as const)('standard CloudEvents attributes encoded as %s', (encoding) => {
    it.each([
      ['ce_dataschema', '/schemas/order', 'Enter an absolute URI for the CloudEvents data schema'],
      ['ce_dataschema', '', 'Enter an absolute URI for the CloudEvents data schema'],
      ['ce_dataschema', 'https://example.com/bad%escape', 'Enter an absolute URI for the CloudEvents data schema'],
      ['ce_subject', '', 'Enter a non-empty CloudEvents subject'],
    ])('reports %s with value %s at the header value', (name, text, message) => {
      const result = kafkaPublishFormSchema.safeParse({
        ...cloudEvents,
        headers: [
          { name: 'correlation-id', encoding: 'utf-8', value: 'request-123' },
          { name, encoding, value: encoding === 'base64' ? btoa(text) : text },
        ],
      })

      expect(result.success).toBe(false)
      if (!result.success)
        expect(result.error.issues).toContainEqual(expect.objectContaining({ path: ['headers', 1, 'value'], message }))
    })

    it.each([
      ['ce_dataschema', 'https://example.com/schemas/order#schema'],
      ['ce_dataschema', 'urn:syntara:schema:order'],
      ['ce_subject', 'order-123'],
    ])('accepts %s with value %s', (name, text) => {
      expect(
        kafkaPublishFormSchema.safeParse({
          ...cloudEvents,
          headers: [{ name, encoding, value: encoding === 'base64' ? btoa(text) : text }],
        }).success
      ).toBe(true)
    })

    it.each(['ce_dataschema', 'ce_subject'])('defers validation of expressions for %s', (name) => {
      expect(
        kafkaPublishFormSchema.safeParse({
          ...cloudEvents,
          headers: [{ name, encoding, value: '${trigger.attribute}' }],
        }).success
      ).toBe(true)
    })
  })

  it('rejects duplicate CloudEvents attributes', () => {
    const entry = { name: 'ce_tenant', encoding: 'utf-8', value: 'value' }
    const result = kafkaPublishFormSchema.safeParse({ ...cloudEvents, headers: [entry, entry] })

    expect(result.success).toBe(false)
    if (!result.success)
      expect(result.error.issues).toContainEqual(expect.objectContaining({ path: ['headers', 1, 'name'] }))
  })

  it('includes the six generated headers in the header limit', () => {
    const entry = { name: 'x', encoding: 'null', value: '' }

    expect(
      kafkaPublishFormSchema.safeParse({ ...cloudEvents, headers: Array.from({ length: 122 }, () => entry) }).success
    ).toBe(true)
    const oversized = kafkaPublishFormSchema.safeParse({
      ...cloudEvents,
      headers: Array.from({ length: 123 }, () => entry),
    })
    expect(oversized.success).toBe(false)
    if (!oversized.success)
      expect(oversized.error.issues).toContainEqual(
        expect.objectContaining({
          path: ['headers'],
          message: 'Use at most 122 custom headers; CloudEvents mode adds six headers',
        })
      )
  })

  it('preserves incomplete CloudEvents fields in a draft', () => {
    const parameters = buildKafkaPublishParameters({
      ...kafkaPublishFormSchema.parse(valid),
      cloudevents_mode: true,
    })

    expect(parameters).toMatchObject({ cloudevents_mode: true, ce_type: '', ce_source: '' })
    expect(kafkaPublishParametersSchema.safeParse(parameters).success).toBe(true)
  })
})

describe('Kafka Publish form contract', () => {
  it.each([
    'null',
    'false',
    'true',
    '0',
    '42',
    '-1.5',
    '""',
    '"hello"',
    '"{\\"ok\\":true}"',
    '[]',
    '[1,2]',
    '{"ok":true}',
    '{"orderId":9007199254740991}',
    '{"orderId":"9007199254740993"}',
    '${trigger.payload}',
    '"${trigger.payload}"',
  ])('accepts JSON or a full template: %s', (payload) => {
    const data = kafkaPublishFormSchema.parse({ ...valid, payload })
    const parameters = buildKafkaPublishParameters(data)
    expect(parameters.payload).toEqual(payload.startsWith('${') ? payload : JSON.parse(payload))
    const reopened = kafkaPublishFormSchema.parse({ ...valid, ...kafkaPublishInitialFields(parameters) })
    expect(buildKafkaPublishParameters(reopened)).toEqual(parameters)
  })

  it.each(['', 'not json', '1e400', '{"nested":1e400}'])('rejects invalid or non-finite JSON: %s', (payload) => {
    expect(kafkaPublishFormSchema.safeParse({ ...valid, payload }).success).toBe(false)
  })

  it.each(['{"orderId":9007199254740993}', '[-9007199254740992]', '9007199254740993e0'])(
    'rejects unsafe integer payloads before saving: %s',
    (payload) => {
      const result = kafkaPublishFormSchema.safeParse({ ...valid, payload })
      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.error.issues[0]?.path).toEqual(['payload'])
        expect(result.error.issues[0]?.message).toContain('9007199254740991')
      }
    }
  )

  it('rejects adjacent expressions in a headers template', () => {
    const result = kafkaPublishFormSchema.safeParse({
      ...valid,
      headers_mode: 'template',
      headers_template: '${trigger.a}${trigger.b}',
    })
    expect(result.success).toBe(false)
    if (!result.success) expect(result.error.issues).toMatchObject([{ path: ['headers_template'] }])
  })

  it.each(['${trigger.topic}', '..', 'topic with spaces'])('rejects dynamic or invalid destinations: %s', (topic) => {
    expect(kafkaPublishFormSchema.safeParse({ ...valid, topic }).success).toBe(false)
  })

  it('preserves binary keys, header order, duplicate names and null/empty values', () => {
    const key = { encoding: 'base64', value: 'AAEC' }
    const headers: WorkflowAPI.components['schemas']['KafkaPublishHeader'][] = [
      { name: 'x', value: null },
      { name: 'x', value: { encoding: 'utf-8', value: '' } },
    ]
    const data = kafkaPublishFormSchema.parse({
      ...valid,
      ...kafkaPublishInitialFields({
        integration_id: valid.integration_id,
        credential_id: valid.credential_id,
        topic: valid.topic,
        payload: null,
        key: { encoding: 'base64', value: 'AAEC' },
        headers: [...headers, { name: 'binary', value: { encoding: 'base64', value: '' } }],
      }),
    })
    expect(buildKafkaPublishParameters(data)).toMatchObject({
      payload: null,
      key,
      headers: [...headers, { name: 'binary', value: { encoding: 'base64', value: '' } }],
      credential_id: valid.credential_id,
    })
  })

  it('preserves a whole-list header template', () => {
    const data = kafkaPublishFormSchema.parse({
      ...valid,
      headers_mode: 'template',
      headers_template: '${trigger.payload.headers}',
    })
    expect(buildKafkaPublishParameters(data).headers).toBe('${trigger.payload.headers}')
  })

  it('rejects a header dictionary and numeric encoded values', () => {
    expect(kafkaPublishFormSchema.safeParse({ ...valid, headers: { x: 'value' } }).success).toBe(false)
    expect(kafkaPublishFormSchema.safeParse({ ...valid, key: { encoding: 'utf-8', value: 42 } }).success).toBe(false)
  })

  it.each(['bad base64', 'AAE', 'AA_E', 'AAEC\n', '='])(
    'rejects invalid Base64 in keys and header values: %s',
    (value) => {
      expect(kafkaPublishFormSchema.safeParse({ ...valid, key: { encoding: 'base64', value } }).success).toBe(false)
      expect(
        kafkaPublishFormSchema.safeParse({ ...valid, headers: [{ name: 'x', encoding: 'base64', value }] }).success
      ).toBe(false)
    }
  )

  it.each(['', 'AAEC', 'AA==', '${trigger.payload.bytes}'])(
    'accepts explicit Base64 or templated bytes: %s',
    (value) => {
      const data = kafkaPublishFormSchema.parse({ ...valid, key: { encoding: 'base64', value } })
      expect(buildKafkaPublishParameters(data).key).toEqual({ encoding: 'base64', value })
    }
  )

  it('counts repeated and null headers toward the limit', () => {
    const entry = { name: 'x', encoding: 'null', value: '' }
    expect(
      kafkaPublishFormSchema.safeParse({ ...valid, headers: Array.from({ length: 128 }, () => entry) }).success
    ).toBe(true)
    const result = kafkaPublishFormSchema.safeParse({ ...valid, headers: Array.from({ length: 129 }, () => entry) })
    expect(result.success).toBe(false)
    if (!result.success) expect(result.error.issues).toContainEqual(expect.objectContaining({ path: ['headers'] }))
  })

  it.each(['', null, undefined])('requires a runtime credential: %s', (credential_id) => {
    const result = kafkaPublishFormSchema.safeParse({ ...valid, credential_id })
    expect(result.success).toBe(false)
    if (!result.success)
      expect(result.error.issues).toContainEqual(
        expect.objectContaining({ path: ['credential_id'], message: 'Select a runtime Kafka credential' })
      )
  })

  it.each([null, undefined])('opens incomplete saved drafts for credential correction: %s', (credential_id) => {
    const saved = kafkaPublishParametersSchema.parse({
      integration_id: valid.integration_id,
      credential_id,
      topic: valid.topic,
      payload: null,
    })
    const fields = kafkaPublishInitialFields(saved)
    expect(fields.credential_id).toBe('')
    expect(kafkaPublishFormSchema.safeParse({ ...valid, ...fields }).success).toBe(false)
  })

  it('blocks an unloaded connection without marking the selected integration as invalid', () => {
    const result = kafkaPublishFormSchema.safeParse({ ...valid, connection_ready: false })

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error.issues).toContainEqual(expect.objectContaining({ path: ['connection_ready'] }))
      expect(result.error.issues).not.toContainEqual(expect.objectContaining({ path: ['integration_id'] }))
    }
  })

  it.each(['integration_id', 'credential_id'])('rejects a templated %s', (name) => {
    expect(kafkaPublishFormSchema.safeParse({ ...valid, [name]: '${trigger.id}' }).success).toBe(false)
  })

  it('validates only the active header source and preserves zero additional retries', () => {
    const data = kafkaPublishFormSchema.parse({
      ...valid,
      headers_mode: 'template',
      headers_template: '${trigger.headers}',
      headers: [{ name: 'draft', encoding: 'base64', value: 'invalid' }],
      settings: { timeout: 30, retry_policy: { max_retries: 0 } },
    })
    expect(buildKafkaPublishParameters(data).headers).toBe('${trigger.headers}')
    expect(data.settings).toEqual({ timeout: 30, retry_policy: { max_retries: 0 } })
    expect(
      kafkaPublishFormSchema.safeParse({ ...valid, headers_mode: 'template', headers_template: 'plain text' }).success
    ).toBe(false)
  })

  it('rejects malformed saved wire structures without coercing their values', () => {
    const parameters = { integration_id: valid.integration_id, topic: valid.topic, payload: null }
    expect(
      kafkaPublishParametersSchema.safeParse({ ...parameters, key: { encoding: 'utf-8', value: 42 } }).success
    ).toBe(false)
    expect(kafkaPublishParametersSchema.safeParse({ ...parameters, headers: { x: 'value' } }).success).toBe(false)
    expect(kafkaPublishParametersSchema.safeParse({ ...parameters, headers: [{ name: 'x' }] }).success).toBe(false)
  })
})

describe('Kafka Publish advisory drafts', () => {
  it.each(['', '   ', '{"result":', '1e400', '{"orderId":9007199254740993}'])(
    'preserves unfinished payload text through serialization and reopening: %s',
    (payload) => {
      const data = { ...kafkaPublishFormSchema.parse(valid), integration_id: '', credential_id: '', topic: '', payload }
      const draft = buildKafkaPublishDraft(data)
      const serialized: unknown = JSON.parse(JSON.stringify(draft.parameters))
      const reopened = kafkaPublishParametersSchema.parse(serialized)
      expect(serialized).not.toHaveProperty('payload')
      expect(kafkaPublishInitialFields(reopened, draft.metadata)).toMatchObject({
        integration_id: '',
        credential_id: '',
        topic: '',
        payload,
      })
    }
  )

  it('removes unfinished text after correction and preserves other metadata', () => {
    const draft = buildKafkaPublishDraft(kafkaPublishFormSchema.parse(valid), {
      __kafkaPublishPayloadDraft: '{"result":',
      __customMessage: 'Keep this',
    })
    expect(draft.parameters.payload).toBeNull()
    expect(draft.metadata).toEqual({ __customMessage: 'Keep this' })
  })

  it('opens omitted or null resource references and payloads as empty fields', () => {
    const parameters = kafkaPublishParametersSchema.parse({ integration_id: null, credential_id: null })
    expect(kafkaPublishInitialFields(parameters)).toMatchObject({
      integration_id: '',
      credential_id: '',
      topic: '',
      payload: '',
    })
  })
})
