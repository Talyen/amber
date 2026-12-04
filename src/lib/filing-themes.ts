export const CROSS_FILING_THEMES: Array<{
  id: string;
  label: string;
  pattern: RegExp;
}> = [
  {
    id: "tariffs",
    label: "Tariffs & Trade",
    pattern: /\b(tariffs?|trade wars?|duties|customs|imports?|geopolitical|china)\b/i,
  },
  {
    id: "ai-capex",
    label: "AI & CapEx Surge",
    pattern: /\b(artificial intelligence|ai|capex|capital expenditures?|data centers?|infrastructure|gpus?|compute)\b/i,
  },
  {
    id: "customer-conc",
    label: "Customer Concentration",
    pattern: /\b(customer concentration|single customer|largest customer|top customer|revenue concentration)\b|\baccounted for \d+(?:\.\d+)?%/i,
  },
  {
    id: "regulatory",
    label: "Export & Regulatory",
    pattern: /\b(export controls?|antitrust|litigation|regulatory|investigations?|doj|ftc|sec inquiry|restatements?)\b/i,
  },
  {
    id: "margins",
    label: "Margins & Demand",
    pattern: /\b(margin pressure|pricing pressure|slowdowns?|decelerat(?:e[ds]?|ing|ion)|demand|inventory|impairment|restructuring)\b/i,
  },
  {
    id: "leadership",
    label: "Leadership & Comp",
    pattern: /\b(ceo|cfo|executives?|departures?|resign(?:s|ed|ing|ations?)?|board|compensation|stock-based|sbc|dilution)\b/i,
  },
];
