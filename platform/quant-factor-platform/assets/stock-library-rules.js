// Library capacity is separate from the existing collection budgets.
export const STOCK_LIBRARY_LIMIT = 6000;
export const STOCK_LIBRARY_PAGE_SIZE = 50;
export const collectionCodeSupported = code => /^(?:00|30|60)\d{4}$/.test(code);
export const stockMarket = code => /^(?:60|68)\d{4}$/.test(code) ? 'sh'
  : /^(?:00|30)\d{4}$/.test(code) ? 'sz'
  : /^(?:920\d{3}|43\d{4}|8[37]\d{4})$/.test(code) ? 'bj' : null;
export function stockLibraryPage(stocks, requestedPage = 0) {
  const pages = Math.max(1, Math.ceil(stocks.length / STOCK_LIBRARY_PAGE_SIZE));
  const page = Math.min(Math.max(0, requestedPage), pages - 1);
  return { page, pages, total: stocks.length,
    records: stocks.slice(page * STOCK_LIBRARY_PAGE_SIZE, (page + 1) * STOCK_LIBRARY_PAGE_SIZE) };
}
