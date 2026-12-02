import { createRoute } from '@tanstack/react-router'
import { z } from 'zod'

import { BuilderEdit, BuilderNew } from '../lazyRoutes'
import { makeRouteComponent } from '../makeRouteComponent'

import { rootRoute } from './__root'

const builderEditSearch = z
  .object({
    fromExecution: z.string().optional(),
    linkExecution: z.string().optional(),
  })
  .catch({})

const builderEditRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/workflow-builder/$workflowId',
  validateSearch: builderEditSearch,
  component: makeRouteComponent(<BuilderEdit />),
})

const builderStepRoute = createRoute({
  getParentRoute: () => builderEditRoute,
  path: 'steps/$stepId',
  validateSearch: builderEditSearch,
})

export const builderRoutes = [
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/workflow-builder/new',
    component: makeRouteComponent(<BuilderNew />),
  }),
  builderEditRoute.addChildren([builderStepRoute]),
]
