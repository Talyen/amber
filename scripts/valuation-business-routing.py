"""Classify filing evidence using the same dated business rules as Amber."""

import json
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parents[1]
FINANCE = ("FinancingReceivableRecordedInvestmentNet", "FinancingReceivableRecordedInvestmentNetCurrent",
           "FinancingReceivableRecordedInvestmentNetNoncurrent", "FinanceReceivablesNetCurrent",
           "FundsHeldForClients", "CustomerFunds", "FundsPayableToCustomers")


def route_companies(companies):
    command = '''
import { readFileSync } from "node:fs";
import { classifyDatedValuationBusiness } from "./src/lib/valuation-business.ts";
const cases = JSON.parse(readFileSync(0, "utf8"));
console.log(JSON.stringify(cases.map(classifyDatedValuationBusiness)));
'''
    raw = subprocess.check_output(["node", "--disable-warning", "MODULE_TYPELESS_PACKAGE_JSON",
                                   "--input-type=module", "-e", command], cwd=ROOT,
                                  input=json.dumps(companies), text=True)
    return json.loads(raw)
