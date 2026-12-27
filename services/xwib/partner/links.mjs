// This module contains no authentication or server configuration.
export function checkedOrigin(raw, allowLocalhost = false) {
  const url = new URL(raw);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.origin !== raw || (url.protocol !== 'https:' &&
    !(allowLocalhost === true && loopback && url.protocol === 'http:'))) {
    throw new TypeError('Use a canonical HTTPS origin without a trailing slash');
  }
  return url.origin;
}

export function previewLink({ spawnOrigin, allowLocalhost }) {
  return checkedOrigin(spawnOrigin, allowLocalhost) + '/world/portal?mode=preview';
}

export function portalLinks({ world, spawnOrigin, allowLocalhost }) {
  if (world !== undefined && (typeof world !== 'string' || world.length > 48 ||
      !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(world))) {
    throw new TypeError('Use the registered world slug');
  }
  const base = checkedOrigin(spawnOrigin, allowLocalhost);
  return Object.freeze({
    preview: previewLink({ spawnOrigin: base, allowLocalhost }),
    ...(world === undefined ? {} : { start: base + '/xwib/start?world=' + world }),
    publicRoom: base + '/world?room=002',
  });
}
