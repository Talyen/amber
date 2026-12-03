export function operatingWithheldReason(reason: string) {
  switch (reason) {
    case "outside-operating-scope": return "Outside the operating-company scope";
    case "outside-healthy-growing-operating-universe": return "Health or revenue growth did not qualify";
    case "periodic-filing-not-current": return "Comparable filing unavailable at the close";
    default: return reason.replaceAll("-", " ");
  }
}
