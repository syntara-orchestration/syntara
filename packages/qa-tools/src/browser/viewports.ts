export type LiveViewport = {
  readonly id: 'desktop' | 'phone';
  readonly label: string;
  readonly width: number;
  readonly height: number;
};

export const LIVE_VIEWPORTS: readonly LiveViewport[] = Object.freeze([
  Object.freeze({ id: 'desktop', label: 'Desktop', width: 1280, height: 800 }),
  Object.freeze({ id: 'phone', label: 'Phone', width: 390, height: 844 }),
]);

export function findLiveViewport(id: unknown): LiveViewport | undefined {
  return LIVE_VIEWPORTS.find((viewport) => viewport.id === id);
}
