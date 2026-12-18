const bdtFormatter = new Intl.NumberFormat('en-BD', {
  style: 'currency',
  currency: 'BDT',
  currencyDisplay: 'narrowSymbol',
  maximumFractionDigits: 0,
});

const bdtPdfNumberFormatter = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

export function formatBDT(amount: number): string {
  return bdtFormatter.format(amount);
}

/**
 * PDFKit's built-in Helvetica font cannot encode the Bengali Taka sign (U+09F3),
 * so PDF invoices use the ISO currency code with two decimals instead.
 */
export function formatBDTForPdf(amount: number): string {
  return `BDT ${bdtPdfNumberFormatter.format(amount)}`;
}
