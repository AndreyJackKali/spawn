// Deliberately plain partner-side HTML. Works on a static host's server adapter
// without a bundler, a platform SDK, client-side JavaScript or a third-party font.
const escape = value => String(value).replace(/[&<>"']/g, c => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[c]);

const styles = `
* { box-sizing: border-box }
body { margin: 0; background: #0f1820; color: #f4f8f6; font: 17px/1.55 system-ui, sans-serif }
main { min-height: 100vh; min-height: 100svh; display: grid; place-items: center; padding: 1.25rem;
       background: radial-gradient(ellipse at 20% 0%, #183835 0, transparent 65%) }
article { width: min(100%, 34rem); min-width: 0; overflow-wrap: anywhere }
header { display: flex; align-items: center; gap: .9rem; color: #a1efd0; font-weight: 650 }
svg { width: 36px; flex: none }
h1 { margin: 1.5rem 0 .85rem; font-size: clamp(2rem,6vw,3rem); line-height: 1.12; letter-spacing: -.04em }
p { color: #c9d7df; margin: .75rem 0 1rem }
nav, form { display: flex; align-items: center; flex-wrap: wrap; gap: .6rem 1.25rem }
nav { margin-top: 1.6rem }
a, button { display: inline-flex; align-items: center; min-height: 46px; padding: .6rem 0; background: none;
  border: 0; color: #e3eee9; font: inherit; font-weight: 600; text-underline-offset: .22em;
  text-decoration: underline; cursor: pointer; text-align: left; max-width: 100% }
.primary { background: #9ff0c9; color: #10231f; padding-inline: 1.2rem; text-decoration: none; border-radius: 9px }
.primary:hover { background: #c0ffdf }
a:focus-visible, button:focus-visible { outline: 3px solid #f9c770; outline-offset: 4px }
footer { font-size: .92rem; border-top: 1px solid #4c5e65; margin-top: 1.7rem; padding-top: .75rem }
footer a { color: #bdd0d7 }
`;

const link = (url, text, primary = false) =>
  `<a href="${escape(url)}"${primary ? ' class="primary"' : ''}>${escape(text)}</a>`;

const form = (nonce, actions) => `<form method="post" action="/xwib/action">
<input type="hidden" name="nonce" value="${escape(nonce)}">
${actions.map(([name, text, primary]) =>
    `<button type="submit" name="action" value="${name}"${primary ? ' class="primary"' : ''}>${text}</button>`
  ).join('')}</form>`;

export function views(label, spawnOrigin, links) {
  function page(title, body, actions, status = 200, footer = '') {
    return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)} · ${escape(label)}</title><style>${styles}</style></head>
<body><main><article><header>
<svg aria-hidden="true" viewBox="0 0 36 40" fill="none" stroke="currentColor" stroke-width="2.5">
<path d="M3 36V17a14 14 0 0128 0v19M9 36V17a8 8 0 0116 0v19M2 36h30"/>
<path d="M14 23h7m-4-4 4 4-4 4" stroke-linecap="round"/></svg>${escape(label)}</header>
<h1>${escape(title)}</h1><p>${escape(body)}</p>
<nav aria-label="Visit controls">${actions}</nav>${footer}</article></main></body></html>`,
    { status, headers: { 'content-type': 'text/html; charset=utf-8' } });
  }

  return {
    home(phase) {
      const title = phase === 'returned' ? 'Welcome back' : phase === 'aborted' ? 'Visit cancelled' : 'The Backrooms';
      const copy = phase === 'returned' || phase === 'aborted' ? 'Your guest is active here again. ' : '';
      return page(title, copy + 'Explore room 002 as a guest. Come back to this world through the return portal.',
        link(links.start, 'Visit SPAWN', true), 200,
        `<footer><a href="${escape(links.preview)}" target="_blank" rel="noopener noreferrer">Preview room 002 in a new tab</a></footer>`);
    },
    consent(nonce) {
      return page('Visit SPAWN?', `Your guest here will pause while you visit room 002 at ${spawnOrigin}. We share this world’s ID and a temporary visit reference. Your profile, wallet and belongings stay here. Return using the portal in SPAWN.`,
        form(nonce, [['confirm', 'Continue to SPAWN', true], ['cancel', 'Stay here']]));
    },
    frozen() {
      return page('Visit in progress', 'Your guest here is paused. Check where the visit stands before resuming.',
        link('/xwib/resume', 'Check visit', true));
    },
    recovery(row, activeUrl, arrived) {
      const { phase, nonce } = row;
      if (phase === 'prepared') {
        return page('Ready to enter', 'Continue your existing visit or cancel it to resume here.',
          form(nonce, [['retry', arrived ? 'Reopen SPAWN' : 'Continue to SPAWN', true], ['abort', 'Cancel visit']]));
      }
      return page(phase === 'active' ? 'Guest in SPAWN' : 'Return in progress',
        'Your guest remains paused here. Reopen SPAWN in the original browser to complete your return.',
        link(activeUrl, 'Reopen SPAWN', true) + link('/xwib/resume', 'Check visit'));
    },
    unavailable(row) {
      const retry = row?.phase === 'preparing'
        ? form(row.nonce, [['retry', 'Retry visit', false], ['abort', 'Cancel visit']]) : '';
      return page('Visit unconfirmed', 'We couldn’t verify your visit. Your guest remains paused. Check again using the original browser.',
        link('/xwib/resume', 'Check visit', true) + retry, 503);
    },
    refused(busy) {
      if (busy) {
        return page('SPAWN is busy', 'Too many visits are starting at once, so nobody travelled. Your guest is active here again. Try once more in a minute.',
          link('/', 'Carry on here', true), 429);
      }
      return page('SPAWN isn’t open yet', 'SPAWN didn’t accept a visit from this world, so nobody travelled. Your guest is active here again.',
        link('/', 'Carry on here', true), 403);
    },
    invalid(status = 400) {
      return page('Visit unavailable', 'This request is missing, expired or no longer current. Open your original browser and check your visit there.',
        link('/', 'Go home', true) + link('/xwib/resume', 'Check visit'), status);
    },
  };
}
