export const LIVE_VIEWPORTS = Object.freeze([
  Object.freeze({ id: 'desktop', label: 'Desktop', width: 1280, height: 800 }),
  Object.freeze({ id: 'phone', label: 'Phone', width: 390, height: 844 })
])

export function findLiveViewport(id) {
  return LIVE_VIEWPORTS.find(viewport => viewport.id === id)
}
