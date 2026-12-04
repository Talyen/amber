export function operatingWithheldReason(reason: string) {
  switch (reason) {
    case "outside-operating-scope": return "This business is outside the operating-company model's scope";
    case "outside-healthy-growing-operating-universe": return "Health or revenue growth did not qualify";
    case "foreign-listed-share-or-currency-unverified": return "Amber could not verify the listed share unit or reporting currency for the foreign filing";
    case "foreign-periodic-basis-unsupported": return "Amber needs comparable financial periods, currency and share units verified from this issuer’s foreign filings";
    case "periodic-filing-not-current": return "A current comparable filing was unavailable at the valuation date";
    case "preferred-claims-unverified": return "Preferred stock claims need further review before Amber can value the common shares";
    case "multiple-listed-share-classes": return "The listed share class could not be matched confidently to the filing data";
    case "comparable-filing-incomplete": return "The filing history lacks the comparable information needed for a valuation";
    case "consolidated-revenue-unverified": return "The filing reports competing revenue measures and Amber could not verify consolidated revenue for both periods";
    case "period-not-profitable": return "The comparable filing period was not profitable";
    case "filed-share-count-capitalization-conflict": return "The filed share count conflicts with the observed market capitalization";
    case "filed-share-basis-needs-reconciliation": return "The filed share count requires reconciliation to this share class";
    default: return reason.replaceAll("-", " ");
  }
}
