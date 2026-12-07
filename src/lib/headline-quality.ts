/** Ticker quote pages ("Apple Inc. (AAPL) Stock Price and Data") are listings, not news. */
export const QUOTE_PAGE_HEADLINE_RE = /\b(?:stock price (?:and|&) data|stock (?:price )?quote)\b/i;

export function isQuotePageHeadline(title: string): boolean {
  return QUOTE_PAGE_HEADLINE_RE.test(title);
}
