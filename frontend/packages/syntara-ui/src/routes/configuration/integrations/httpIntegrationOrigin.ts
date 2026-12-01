/** Validate the HTTPS origin trusted to receive an HTTP integration's bearer token. */
export function httpIntegrationOriginError(value: string | undefined): string | undefined {
  if (!value) return 'HTTPS origin is required'
  try {
    const url = new URL(value)
    if (
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      url.pathname === '/' &&
      !url.search &&
      !url.hash
    ) {
      return undefined
    }
  } catch {
    return 'Must be a valid HTTPS origin'
  }
  return 'Use an HTTPS origin without a path, query, fragment or URL credentials'
}
