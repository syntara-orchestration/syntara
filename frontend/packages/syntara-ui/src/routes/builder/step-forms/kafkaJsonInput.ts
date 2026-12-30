/** Prevent JSON numbers that would change when sent through a JavaScript client. */
export function parseKafkaJson(text: string): unknown {
  return JSON.parse(text, (_key, value: unknown) => {
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) throw new RangeError('Enter a finite JSON number')
      if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
        throw new RangeError(
          'Enter an integer between -9007199254740991 and 9007199254740991, or use a string if allowed'
        )
      }
    }
    return value
  }) as unknown
}
