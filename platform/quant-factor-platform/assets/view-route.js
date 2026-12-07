const deepLinkViews = new Set(['data-collection', 'factor-activity', 'backtest-center']);
import {collectionSections,legacyCollectionRoutes} from './collection-model.js';
const collectionPanes = new Set([...Object.keys(collectionSections),...Object.keys(legacyCollectionRoutes)]);

export function parseCollectionHash(hash) {
  if(typeof hash!=='string')return null;
  let value;try{value=decodeURIComponent(hash).replace(/[\s`。.]+$/gu,'');}catch{return null;}
  const match=/^#data-collection\/([a-z-]+)(?:\/([a-z-]+))?$/.exec(value);
  if(!match||!collectionPanes.has(match[1]))return null;
  if(match[2]&&!collectionSections[match[1]]?.includes(match[2]))return null;
  return match[1];
}

export function parseCollectionRoute(hash){
  const view=parseCollectionHash(hash);if(!view)return null;
  if(legacyCollectionRoutes[view])return {...legacyCollectionRoutes[view]};
  const normalized=decodeURIComponent(hash).replace(/[\s`。.]+$/gu,'');
  return {view,section:normalized.split('/')[2]||collectionSections[view][0]};
}

export function parseDeepLinkHash(hash) {
  if (typeof hash !== 'string' || !hash.startsWith('#')) return null;
  let view;
  try {
    view = decodeURIComponent(hash.slice(1)).replace(/[\s`。.]+$/gu, '');
  } catch {
    return null;
  }
  return view === 'investor-research' ? 'backtest-center' : deepLinkViews.has(view) ? view : parseCollectionHash(hash) ? 'data-collection' : null;
}
