/**
 * ─── Cross-Browser Visual Viewport Synchronization Utility ─────────────────────
 * Keeps the watch room pinned to the visual viewport on mobile devices (iOS Safari,
 * Android Chrome, Samsung Internet, Brave), preventing document-level scrolling and
 * ensuring the top 16:9 video player remains pinned and 100% visible when the
 * virtual keyboard opens.
 */

export function bindVisualViewport({
  containerEl,
  chatMessagesEl,
  inputEl,
  onKeyboardStateChange,
} = {}) {
  if (!containerEl) return () => {};

  let isKeyboardOpen = false;
  let rafId = null;
  let timeoutId = null;

  function isMobile() {
    return window.innerWidth <= 768;
  }

  function isNearBottom(el, threshold = 160) {
    if (!el) return true;
    return el.scrollHeight - el.scrollTop - el.clientHeight <= threshold;
  }

  function scrollToBottom(el) {
    if (!el) return;
    if (rafId) cancelAnimationFrame(rafId);
    rafId = requestAnimationFrame(() => {
      el.scrollTop = el.scrollHeight;
    });
  }

  function resetWindowScroll() {
    if (window.scrollY !== 0 || window.scrollX !== 0) {
      window.scrollTo(0, 0);
    }
    if (document.documentElement.scrollTop !== 0) {
      document.documentElement.scrollTop = 0;
    }
    if (document.body.scrollTop !== 0) {
      document.body.scrollTop = 0;
    }
  }

  function handleViewportChange() {
    if (!isMobile()) {
      // Desktop: remove inline overrides and keyboard classes
      containerEl.style.height = '';
      containerEl.style.transform = '';
      containerEl.classList.remove('keyboard-open');
      isKeyboardOpen = false;
      return;
    }

    const vv = window.visualViewport;
    const windowH = window.innerHeight;
    const currentH = vv ? vv.height : windowH;
    const offsetTop = (vv && vv.offsetTop) ? vv.offsetTop : 0;

    // Detect if virtual keyboard is active (viewport compressed by >= 80px or input focused with height reduction)
    const activeEl = document.activeElement;
    const isInputFocused = activeEl && (
      activeEl === inputEl ||
      activeEl.tagName === 'INPUT' ||
      activeEl.tagName === 'TEXTAREA'
    );
    const keyboardActive = (windowH - currentH >= 80) || (isInputFocused && currentH <= windowH * 0.85);

    const wasNearBottom = isNearBottom(chatMessagesEl);

    if (keyboardActive !== isKeyboardOpen) {
      isKeyboardOpen = keyboardActive;
      containerEl.classList.toggle('keyboard-open', isKeyboardOpen);
      onKeyboardStateChange?.(isKeyboardOpen);

      if (isKeyboardOpen && wasNearBottom) {
        scrollToBottom(chatMessagesEl);
        if (timeoutId) clearTimeout(timeoutId);
        timeoutId = setTimeout(() => {
          scrollToBottom(chatMessagesEl);
        }, 120);
      }
    }

    // Counteract any document scroll that iOS Safari or Android attempted
    resetWindowScroll();

    // Dynamically lock shell container height & translation to visual viewport
    const targetHeight = Math.round(currentH);
    const targetTop = Math.round(offsetTop);

    containerEl.style.height = `${targetHeight}px`;
    containerEl.style.transform = targetTop ? `translateY(${targetTop}px)` : '';

    if (isKeyboardOpen && wasNearBottom) {
      scrollToBottom(chatMessagesEl);
    }
  }

  // Visual viewport events
  const vv = window.visualViewport;
  if (vv) {
    vv.addEventListener('resize', handleViewportChange, { passive: true });
    vv.addEventListener('scroll', handleViewportChange, { passive: true });
  }

  // Window scroll & resize listeners
  window.addEventListener('scroll', resetWindowScroll, { passive: true });
  window.addEventListener('resize', handleViewportChange, { passive: true });

  // Input focus and blur handlers
  function onInputFocus() {
    resetWindowScroll();
    const wasNearBottom = isNearBottom(chatMessagesEl);
    if (wasNearBottom) {
      scrollToBottom(chatMessagesEl);
    }
    // Handle keyboard animation transition
    if (timeoutId) clearTimeout(timeoutId);
    timeoutId = setTimeout(() => {
      resetWindowScroll();
      handleViewportChange();
      if (wasNearBottom) {
        scrollToBottom(chatMessagesEl);
      }
    }, 140);
  }

  function onInputBlur() {
    if (timeoutId) clearTimeout(timeoutId);
    timeoutId = setTimeout(() => {
      resetWindowScroll();
      handleViewportChange();
    }, 100);
  }

  if (inputEl) {
    inputEl.addEventListener('focus', onInputFocus, { passive: true });
    inputEl.addEventListener('blur', onInputBlur, { passive: true });
  }

  // Also trap focusin on container in case other inputs (e.g. search bars) are focused
  containerEl.addEventListener('focusin', onInputFocus, { passive: true });
  containerEl.addEventListener('focusout', onInputBlur, { passive: true });

  // Initial calculation
  handleViewportChange();

  // Return cleanup function
  return function cleanup() {
    if (vv) {
      vv.removeEventListener('resize', handleViewportChange);
      vv.removeEventListener('scroll', handleViewportChange);
    }
    window.removeEventListener('scroll', resetWindowScroll);
    window.removeEventListener('resize', handleViewportChange);

    if (inputEl) {
      inputEl.removeEventListener('focus', onInputFocus);
      inputEl.removeEventListener('blur', onInputBlur);
    }

    containerEl.removeEventListener('focusin', onInputFocus);
    containerEl.removeEventListener('focusout', onInputBlur);

    if (rafId) cancelAnimationFrame(rafId);
    if (timeoutId) clearTimeout(timeoutId);

    containerEl.style.height = '';
    containerEl.style.transform = '';
    containerEl.classList.remove('keyboard-open');
  };
}
