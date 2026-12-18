const deepLinkViews = new Set([
  'dashboard', 'quant-engineer', 'data-collection', 'research-agent', 'factor-library',
  'strategy-library', 'research-pipeline', 'backtest-center', 'factor-activity',
  'position-stress', 'data-backtest', 'model-explanation', 'changelog',
]);
export const paperPages=Object.freeze(['screen','setup','execution','plan','monitor','activity','review','accounts','tools','manual','orders','virtual','observe','replay','data','autosync','backtest','step']);
export function parsePaperHash(hash){
  if(hash==='#paper'||hash==='#paper/flow')return 'flow';
  const match=typeof hash==='string'&&/^#paper\/([a-z]+)$/.exec(hash);
  return match&&paperPages.includes(match[1])?match[1]:null;
}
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
  if (view === 'research-strategy') return 'research-agent';
  if (view === 'evidence-retest' || view === 'investor-research') return 'backtest-center';
  if (deepLinkViews.has(view)) return view;
  if (parsePaperHash(hash)) return 'paper';
  return parseCollectionHash(hash) ? 'data-collection' : null;
}

// A parent view must not replace a more specific collection or paper bookmark.
export function workspaceUrl(view, location) {
  if (parseDeepLinkHash(location.hash) === view) return null;
  return view === 'backtest-center' ? '#investor-research' : '#' + view;
}
