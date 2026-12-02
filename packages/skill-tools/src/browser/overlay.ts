import { fileURLToPath } from 'node:url';

declare global {
  interface Window {
    __qaAgentInputOverlayCleanup?: () => void;
  }
}

const OVERLAY_ID = 'qa-agent-input-overlay';

/** Install the visible input indicator into the current app page. */
export function installInputOverlay(): void {
  const existingCleanup = window.__qaAgentInputOverlayCleanup;
  if (typeof existingCleanup === 'function') return;

  const root = document.createElement('div');
  root.id = 'qa-agent-input-overlay';
  root.setAttribute('aria-hidden', 'true');
  Object.assign(root.style, {
    position: 'fixed',
    inset: '0',
    zIndex: '2147483647',
    pointerEvents: 'none',
  });

  const style = document.createElement('style');
  style.textContent = `
    #qa-agent-input-overlay .qa-agent-input-badge {
      position: absolute;
      top: 12px;
      right: 12px;
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 8px 10px;
      border: 1px solid #6a6e73;
      border-radius: 6px;
      color: #fff;
      background: rgb(21 21 21 / 94%);
      box-shadow: 0 2px 8px rgb(0 0 0 / 35%);
      font: 600 13px/1.2 system-ui, sans-serif;
      opacity: 0;
      transform: translateY(-4px) scale(.98);
      transition: opacity 120ms ease, transform 120ms ease;
    }
    #qa-agent-input-overlay .qa-agent-input-badge[data-visible="true"] {
      opacity: 1;
      transform: translateY(0) scale(1);
    }
    #qa-agent-input-overlay .qa-agent-input-label {
      color: #d2d2d2;
      font-size: 11px;
      font-weight: 600;
      letter-spacing: .02em;
      white-space: nowrap;
    }
    #qa-agent-input-overlay .qa-agent-input-keys,
    #qa-agent-input-overlay .qa-agent-input-click {
      display: inline-flex;
      align-items: center;
      gap: 5px;
    }
    #qa-agent-input-overlay kbd {
      display: inline-flex;
      min-width: 24px;
      min-height: 22px;
      align-items: center;
      justify-content: center;
      padding: 2px 6px;
      border: 1px solid #c7c7c7;
      border-bottom-width: 2px;
      border-radius: 4px;
      color: #151515;
      background: #f0f0f0;
      box-shadow: 0 1px 0 rgb(0 0 0 / 28%);
      font: 700 12px/1.1 ui-monospace, SFMono-Regular, Consolas, monospace;
      white-space: nowrap;
      animation: qa-agent-key-press 160ms cubic-bezier(.2, 0, 0, 1) both;
    }
    #qa-agent-input-overlay .qa-agent-input-plus {
      color: #d2d2d2;
      font: 500 12px/1 system-ui, sans-serif;
    }
    #qa-agent-input-overlay .qa-agent-input-click-label {
      color: #fff;
      font-weight: 700;
      white-space: nowrap;
    }
    #qa-agent-input-overlay .qa-agent-input-coordinates {
      color: #f0f0f0;
      font: 600 12px/1.2 ui-monospace, SFMono-Regular, Consolas, monospace;
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }
    #qa-agent-input-overlay .qa-agent-input-ripple {
      position: fixed;
      width: 20px;
      height: 20px;
      border: 2px solid var(--pf-t--global--color--brand--default, #0066cc);
      border-radius: 50%;
      background: rgb(0 102 204 / 12%);
      box-shadow: 0 0 0 1px rgb(255 255 255 / 80%);
      transform: translate(-50%, -50%);
      animation: qa-agent-click-ripple var(--pf-t--global--motion--duration--slide-in--default, 400ms) cubic-bezier(0, 0, .2, 1) both;
    }
    #qa-agent-input-overlay .qa-agent-input-ripple::after {
      position: absolute;
      top: 50%;
      left: 50%;
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: var(--pf-t--global--color--brand--default, #0066cc);
      content: "";
      transform: translate(-50%, -50%);
    }
    @keyframes qa-agent-click-ripple {
      from { opacity: .95; transform: translate(-50%, -50%) scale(.35); }
      to { opacity: 0; transform: translate(-50%, -50%) scale(3); }
    }
    @keyframes qa-agent-key-press {
      0% { transform: translateY(-2px); box-shadow: 0 3px 0 rgb(0 0 0 / 35%); }
      65% { transform: translateY(1px); box-shadow: 0 0 0 rgb(0 0 0 / 28%); }
      100% { transform: translateY(0); }
    }
    @media (prefers-reduced-motion: reduce) {
      #qa-agent-input-overlay .qa-agent-input-badge { transition: none; }
      #qa-agent-input-overlay kbd,
      #qa-agent-input-overlay .qa-agent-input-ripple { animation: none; }
    }
  `;

  const badge = document.createElement('div');
  badge.className = 'qa-agent-input-badge';
  const label = document.createElement('span');
  label.className = 'qa-agent-input-label';
  label.textContent = 'Agent input';
  badge.append(label);
  root.append(style, badge);
  document.documentElement.append(root);

  const timers = new Set<ReturnType<typeof setTimeout>>();
  const removeAfter = (element: Element, delay: number): void => {
    const timer = setTimeout(() => {
      element.remove();
      timers.delete(timer);
    }, delay);
    timers.add(timer);
  };
  let badgeTimer: ReturnType<typeof setTimeout> | undefined;
  const show = (content: Node): void => {
    badge.replaceChildren(label, content);
    badge.dataset['visible'] = 'true';
    if (badgeTimer !== undefined) clearTimeout(badgeTimer);
    badgeTimer = setTimeout(() => {
      delete badge.dataset['visible'];
    }, 2800);
  };
  const showKeys = (keys: readonly string[]): void => {
    const row = document.createElement('span');
    row.className = 'qa-agent-input-keys';
    keys.forEach((key, index) => {
      if (index > 0) {
        const plus = document.createElement('span');
        plus.className = 'qa-agent-input-plus';
        plus.textContent = '+';
        row.append(plus);
      }
      const keycap = document.createElement('kbd');
      keycap.textContent = key;
      row.append(keycap);
    });
    show(row);
  };
  const showClick = (x: number, y: number): void => {
    const content = document.createElement('span');
    content.className = 'qa-agent-input-click';
    const action = document.createElement('span');
    action.className = 'qa-agent-input-click-label';
    action.textContent = 'Click';
    const coordinates = document.createElement('span');
    coordinates.className = 'qa-agent-input-coordinates';
    coordinates.textContent = `(${x}, ${y})`;
    content.append(action, coordinates);
    show(content);

    const ripple = document.createElement('span');
    ripple.className = 'qa-agent-input-ripple';
    ripple.style.left = `${x}px`;
    ripple.style.top = `${y}px`;
    root.append(ripple);
    removeAfter(ripple, 700);
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    let keys: string[] | null = null;
    if (event.key === 'Tab') keys = event.shiftKey ? ['Shift', 'Tab'] : ['Tab'];
    else if (event.key === 'Enter') keys = ['Enter'];
    else if (event.key === 'Escape') keys = ['Escape'];
    else if (event.key === ' ') keys = ['Space'];
    else if (event.key.startsWith('Arrow')) keys = [event.key];
    if (keys !== null) showKeys(keys);
  };

  const onPointerDown = (event: PointerEvent): void => {
    showClick(Math.round(event.clientX), Math.round(event.clientY));
  };

  document.addEventListener('keydown', onKeyDown, true);
  document.addEventListener('pointerdown', onPointerDown, true);

  window.__qaAgentInputOverlayCleanup = () => {
    if (badgeTimer !== undefined) clearTimeout(badgeTimer);
    timers.forEach((timer) => clearTimeout(timer));
    document.removeEventListener('keydown', onKeyDown, true);
    document.removeEventListener('pointerdown', onPointerDown, true);
    root.remove();
    delete window.__qaAgentInputOverlayCleanup;
  };
}

/** The standalone script injected into the app page. */
export function renderInputOverlay(): string {
  return `(${installInputOverlay.toString()})()`;
}

/** The generated browser asset kept next to the skill instructions. */
export function overlayScriptPath(): string {
  return fileURLToPath(
    new URL('../../../../.agents/skills/my-qa-pr-run/scripts/agent_input_overlay.js', import.meta.url),
  );
}

export { OVERLAY_ID };
