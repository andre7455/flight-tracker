/**
 * @param {{ onRequest?: () => void, isAvailable?: () => boolean,
 *   onLayout?: () => void, onEnter?: () => void, onExit?: () => void }} [options]
 */
export function createFollowedFocus({
  onRequest,
  isAvailable,
  onLayout,
  onEnter,
  onExit,
} = {}) {
  const workspace = document.querySelector('main.workspace');
  const button = /** @type {HTMLButtonElement} */ (
    document.querySelector('#followed-fullscreen')
  );
  const host = document.querySelector('#followed-focus-details');
  const status = /** @type {HTMLElement} */ (
    document.querySelector('#followed-focus-status')
  );
  const theme = /** @type {HTMLButtonElement} */ (
    document.querySelector('#followed-focus-theme')
  );
  let active = false;
  let placement = null;
  let pending = null;
  let nativeOwned = false;
  let layoutFrame = null;

  function layout() {
    if (layoutFrame !== null) cancelAnimationFrame(layoutFrame);
    layoutFrame = requestAnimationFrame(() => {
      layoutFrame = null;
      onLayout?.();
    });
  }

  function updateControls() {
    const label = active ? 'Exit fullscreen' : 'Enter fullscreen';
    button
      .querySelector('svg path')
      ?.setAttribute(
        'd',
        active
          ? 'M3 8h5V3m8 0v5h5M8 21v-5H3m18 0h-5v5'
          : 'M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5',
      );
    button.title = label;
    button.setAttribute('aria-label', label);
    button.setAttribute('aria-pressed', String(active));
    if (status) status.hidden = !active;
    if (theme) theme.hidden = !active;
  }

  function releaseFullscreen() {
    if (document.fullscreenElement !== workspace || !document.exitFullscreen) return;
    try {
      Promise.resolve(document.exitFullscreen()).catch(() => {});
    } catch {
      /* CSS focus mode does not depend on the native fullscreen API. */
    }
  }

  function exit() {
    if (!active) return;
    active = false;
    if (pending) pending.cancelled = true;
    const shouldRelease = nativeOwned || pending !== null;
    nativeOwned = false;
    document.body.classList.remove('followed-focus');
    if (placement) {
      const {
        card, marker, parent, next,
      } = placement;
      // The marker preserves the exact position even if siblings changed meanwhile.
      if (marker.parentNode) marker.replaceWith(card);
      else if (parent.isConnected) {
        parent.insertBefore(card, next?.parentNode === parent ? next : null);
      } else workspace.querySelector('.map-section')?.append(card);
      placement = null;
    }
    updateControls();
    if (shouldRelease) releaseFullscreen();
    button.focus({ preventScroll: true });
    onExit?.();
    layout();
  }

  function enter() {
    if (active || !workspace || !host || !button) return;
    // Keep mode selection and the native fullscreen request in the same gesture.
    onRequest?.();
    if (!isAvailable?.()) return;
    active = true;
    const card = document.querySelector('#detail-card');
    if (card?.parentNode && card.parentNode !== host) {
      const marker = document.createComment('followed-focus detail position');
      placement = {
        card,
        marker,
        parent: card.parentNode,
        next: card.nextSibling,
      };
      card.before(marker);
      host.append(card);
    }
    document.querySelector('.sidebar')?.classList.remove('open');
    document.querySelector('#mobile-toggle')?.setAttribute('aria-expanded', 'false');
    document.body.classList.add('followed-focus');
    updateControls();
    button.focus({ preventScroll: true });
    onEnter?.();
    layout();

    // Never overlap requests or take ownership of somebody else's fullscreen.
    if (
      !active
      || pending
      || document.fullscreenElement
      || !workspace.requestFullscreen
    ) return;
    const request = { cancelled: false };
    pending = request;
    try {
      Promise.resolve(workspace.requestFullscreen())
        .then(
          () => {
            if (request.cancelled || !active) releaseFullscreen();
            else nativeOwned = document.fullscreenElement === workspace;
          },
          () => {
            // Denial/unsupported fullscreen leaves the viewport-focused layout intact.
          },
        )
        .finally(() => {
          if (pending === request) pending = null;
          layout();
        });
    } catch {
      pending = null;
      layout();
    }
  }

  button?.addEventListener('click', () => {
    if (active) exit();
    else enter();
  });
  theme?.addEventListener('click', () => {
    /** @type {HTMLButtonElement} */ (
      document.querySelector('#theme-toggle')
    )?.click();
  });
  // Window capture runs before the application's document-level deselect handler.
  window.addEventListener(
    'keydown',
    (event) => {
      if (!active || event.key !== 'Escape') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      exit();
    },
    true,
  );
  document.addEventListener('fullscreenchange', () => {
    if (document.fullscreenElement === workspace) {
      if (pending?.cancelled) releaseFullscreen();
      else if (active && pending) nativeOwned = true;
    } else if (nativeOwned) {
      nativeOwned = false;
      exit();
    }
    layout();
  });
  window.addEventListener('resize', () => {
    if (active) layout();
  });

  return {
    get active() {
      return active;
    },
    exit,
  };
}

export default createFollowedFocus;
