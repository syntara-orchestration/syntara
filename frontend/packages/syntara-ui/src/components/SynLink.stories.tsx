import type { Meta, StoryObj } from '@storybook/tanstack-react'
import { createRootRoute, createRoute } from '@tanstack/react-router'

import { SynLink } from './SynLink'

// Wildcard route allows target paths like /workflows to match without router errors
const rootRoute = createRootRoute()
const mockRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '$',
})

type SynLinkStoryArgs = {
  to: string
  children: string
  className?: string
  preload?: 'intent' | 'render' | 'viewport' | false
  isInline?: boolean
}

const meta: Meta<SynLinkStoryArgs> = {
  component: SynLink,
  tags: ['autodocs'],
  parameters: {
    tanstack: {
      router: {
        route: mockRoute,
      },
    },
    docs: {
      description: {
        component:
          'A PatternFly-styled TanStack Router link that preserves right-click, cmd-click, and middle-click semantics. TanStack link options such as route parameters and preloading pass through. The asMenuItem option renders the router anchor directly so PatternFly can apply menu item styles and keyboard behavior to it. Defaults to `isInline` (dotted underline, text baseline) for links inside text; pass `isInline={false}` for link buttons placed alongside other buttons (for example a form footer Cancel).',
      },
    },
  },
}
export default meta

type Story = StoryObj<typeof meta>

export const Default: Story = {
  args: {
    to: '/workflows',
    children: 'View workflows',
  },
}

export const WithCustomClassName: Story = {
  name: 'With custom className',
  args: {
    to: '/workflows',
    children: 'Styled link',
    className: 'pf-v6-u-font-weight-bold',
  },
}

export const FooterLinkButton: Story = {
  name: 'Footer link button (non-inline)',
  args: {
    to: '/workflows',
    children: 'Cancel',
    isInline: false,
  },
}

export const WithRouterPreloading: Story = {
  name: 'With router preloading',
  args: {
    to: '/workflows',
    children: 'Preload workflows on intent',
    preload: 'intent',
  },
}
