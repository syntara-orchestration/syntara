import { lstatSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, resolve } from 'node:path';

export const HANDOFF_DIRECTORY_PREFIX = 'syn-qa-login-';
export const HANDOFF_FILE_NAME = 'login_once.js';

/** Statuses the one-use login script may report. Nothing else reaches the agent. */
export const HANDOFF_STATUSES = Object.freeze([
  'authenticated',
  'wrong_origin',
  'login_fields_not_found',
  'login_button_not_found',
  'login_not_confirmed',
  'handoff_failed',
] as const);

export type HandoffStatus = (typeof HANDOFF_STATUSES)[number];

export type ScriptKind = 'overlay' | 'handoff';

export type ClassifyOptions = {
  readonly overlayScript: string;
  readonly tempRoot?: string | undefined;
  readonly uid?: number | undefined;
};

/**
 * A page may only be acted on while it is blank (before the first navigation) or
 * on the configured local app origin.
 */
/** Chromium error pages are recoverable: a later goto can return to the app origin. */
export function isRecoverableNavigationError(pageUrl: string): boolean {
  return pageUrl.startsWith('chrome-error://');
}

export function isAppOrigin(pageUrl: string, appOrigin: string): boolean {
  if (pageUrl === 'about:blank') return true;
  let origin: string;
  try {
    origin = new URL(pageUrl).origin;
  } catch {
    return false;
  }
  return origin === appOrigin;
}

/**
 * Classify a script path as the bundled overlay or a validated private login
 * handoff. Anything else is refused before any file is read or injected.
 */
export function classifyScriptPath(path: string, options: ClassifyOptions): ScriptKind {
  const { overlayScript, tempRoot = tmpdir(), uid = process.getuid?.() } = options;
  if (path.length === 0) throw new Error('Script path is required');
  const resolved = resolve(path);
  if (resolved === resolve(overlayScript)) {
    const info = lstatSync(resolved);
    if (info.isSymbolicLink() || !info.isFile()) throw new Error('The bundled input overlay is not a regular file');
    return 'overlay';
  }

  let info;
  try {
    info = lstatSync(resolved);
  } catch {
    throw new Error('Only the bundled input overlay or a private login handoff may be injected');
  }
  if (info.isSymbolicLink() || !info.isFile() || (info.mode & 0o777) !== 0o600) {
    throw new Error('The login handoff must be a private regular file');
  }
  if (uid !== undefined && info.uid !== uid) throw new Error('The login handoff is not owned by the current user');
  if (basename(resolved) !== HANDOFF_FILE_NAME) throw new Error('The login handoff has an unexpected file name');

  const parent = dirname(resolved);
  const parentInfo = lstatSync(parent);
  if (parentInfo.isSymbolicLink() || !parentInfo.isDirectory() || (parentInfo.mode & 0o777) !== 0o700) {
    throw new Error('The login handoff directory must be private');
  }
  if (uid !== undefined && parentInfo.uid !== uid)
    throw new Error('The login handoff directory is not owned by the current user');
  if (!basename(parent).startsWith(HANDOFF_DIRECTORY_PREFIX))
    throw new Error('The login handoff directory has an unexpected name');
  if (realpathSync(dirname(parent)) !== realpathSync(resolve(tempRoot))) {
    throw new Error('The login handoff must live in the system temporary directory');
  }
  return 'handoff';
}

export type SanitizedHandoff = { readonly status: HandoffStatus };

/** Reduce an evaluated login-script result to a fixed, non-secret status object. */
export function sanitizeHandoffResult(value: unknown): SanitizedHandoff {
  const status =
    typeof value === 'object' && value !== null && 'status' in value && typeof value.status === 'string'
      ? value.status
      : '';
  const known = HANDOFF_STATUSES.find((candidate) => candidate === status);
  return Object.freeze({ status: known ?? 'handoff_failed' });
}
