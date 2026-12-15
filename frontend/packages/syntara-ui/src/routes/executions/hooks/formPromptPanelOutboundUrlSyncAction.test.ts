import { describe, expect, it } from 'vitest'

import { getFormPromptOutboundUrlSyncAction } from './formPromptPanelOutboundUrlSyncAction'

describe('getFormPromptOutboundUrlSyncAction', () => {
  it('returns none when executionId is missing', () => {
    expect(
      getFormPromptOutboundUrlSyncAction({
        executionId: undefined,
        wasPanelOpen: true,
        panelOpen: false,
        selectedFormPromptId: 'fp-1',
        formPromptIdFromUrl: 'fp-1',
      })
    ).toBe('none')
  })

  it('returns clear-url when the panel closes while the URL still has a prompt', () => {
    expect(
      getFormPromptOutboundUrlSyncAction({
        executionId: 'exec-1',
        wasPanelOpen: true,
        panelOpen: false,
        selectedFormPromptId: 'fp-1',
        formPromptIdFromUrl: 'fp-1',
      })
    ).toBe('clear-url')
  })

  it('returns set-url when the panel opens without a URL param', () => {
    expect(
      getFormPromptOutboundUrlSyncAction({
        executionId: 'exec-1',
        wasPanelOpen: false,
        panelOpen: true,
        selectedFormPromptId: 'fp-2',
        formPromptIdFromUrl: null,
      })
    ).toBe('set-url')
  })

  it('returns none when the panel opens and the URL already matches', () => {
    expect(
      getFormPromptOutboundUrlSyncAction({
        executionId: 'exec-1',
        wasPanelOpen: false,
        panelOpen: true,
        selectedFormPromptId: 'fp-2',
        formPromptIdFromUrl: 'fp-2',
      })
    ).toBe('none')
  })
})
