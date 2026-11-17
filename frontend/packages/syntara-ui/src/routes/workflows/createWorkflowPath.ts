import { AppRoute } from '../../app/AppRoute'

export function createWorkflowPath(projectId?: string): string {
  const route = AppRoute.WorkflowBuilder.New
  return projectId ? `${route}?${new URLSearchParams({ projectId })}` : route
}
