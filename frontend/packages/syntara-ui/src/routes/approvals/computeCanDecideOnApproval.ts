/**
 * Pure utility function to determine if the current user can decide on an approval
 * based on approver list configuration (approver_users and approver_groups).
 *
 * This is the core logic extracted from useCanDecideApproval hook, made reusable
 * for both per-row checks and bulk select-all operations.
 *
 * Authorization logic:
 * 1. If resolved approver rows exist, user must match a user or group entry
 * 2. If approvers were authored but every resolved row is gone → deny
 * 3. If no approvers were authored (both lists empty/absent) → allow (AC5)
 *
 * SECURITY NOTE: This is a UX-only check. The backend ALWAYS validates and returns 403.
 * See syntara/approvals/services/approval_service.py:_is_user_authorized_approver()
 */

import type { ApprovalWithDetails } from './Approvals'

type ApproverFields = Pick<ApprovalWithDetails, 'approver_users' | 'approver_groups'>

/**
 * Whether the UI must load the current user's group memberships before deciding
 * selectability for this approval (mirrors useCanDecideApproval).
 */
export function approvalRequiresUserGroupsQuery(
  approval: ApproverFields,
  currentUsername: string | null,
  currentUserId: string | null
): boolean {
  const approverUsers = approval.approver_users
  const approverGroups = approval.approver_groups
  const hasApprovers = (approverUsers?.length ?? 0) > 0 || (approverGroups?.length ?? 0) > 0
  const isDirectMatch = Boolean(currentUsername && approverUsers?.some((user) => user.username === currentUsername))

  return Boolean(hasApprovers && !isDirectMatch && approverGroups && approverGroups.length > 0 && currentUserId)
}

export function computeCanDecideOnApproval(
  approval: ApprovalWithDetails,
  currentUsername: string | null,
  userGroups: ReadonlyArray<{ id: string; name: string }>
): boolean {
  const approverUsers = approval.approver_users
  const approverGroups = approval.approver_groups

  // Empty resolved lists: only unrestricted when approvers were never authored.
  if (!approverUsers?.length && !approverGroups?.length) {
    return !approval.approvers_configured
  }

  // Check if current user is in approver_users list
  if (currentUsername && approverUsers?.some((user) => user.username === currentUsername)) {
    return true
  }

  // Check if current user is member of any approver_groups (by ID to handle renames)
  if (approverGroups && approverGroups.length > 0) {
    const userGroupIds = new Set(userGroups.map((g) => g.id))
    if (approverGroups.some((group) => userGroupIds.has(group.id))) {
      return true
    }
  }

  return false
}
