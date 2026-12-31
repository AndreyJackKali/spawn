import { portalLinks } from './links.mjs';

// Optional progressive enhancement. The host owns the accessible name, styling
// and HTTPS preview link. Never replace its origin or follow a user-supplied URL.
export function enhancePortal(element) {
  const anchor = element.querySelector(':scope > a[href]');
  if (!anchor) return false;
  try {
    const links = portalLinks({
      spawnOrigin: new URL(anchor.href).origin,
      world: element.getAttribute('world'),
    });
    if (anchor.href !== links.preview || !links.start) return false;
    anchor.href = links.start;
    anchor.target = '_top';
    anchor.rel = 'noopener noreferrer';
    return true;
  } catch { return false; }
}

if (globalThis.customElements && !customElements.get('xwib-portal')) {
  customElements.define('xwib-portal', class extends HTMLElement {
    connectedCallback() { enhancePortal(this); }
  });
}
