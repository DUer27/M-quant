const deepLinkViews = new Set(['data-collection', 'factor-activity']);

export function parseDeepLinkHash(hash) {
  if (typeof hash !== 'string' || !hash.startsWith('#')) return null;
  let view;
  try {
    view = decodeURIComponent(hash.slice(1)).replace(/[\s`。.]+$/gu, '');
  } catch {
    return null;
  }
  return deepLinkViews.has(view) ? view : null;
}
