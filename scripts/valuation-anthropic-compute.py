"""Reproduce the December 2026 Anthropic research scenarios. USD and shares in billions."""
import json
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
REPORT = ROOT / "research/valuation/anthropic-compute.json"
AS_OF = date(2026, 12, 3)
EXIT = date(2031, 9, 30)
DISCOUNT_YEARS = (EXIT - AS_OF).days / 365.25
MIX = 26.306 / 33.242
SERVING_RATIO = .95 * 4.812 / 33.242
NONCOMPUTE_RATIO = (34.502 - 18.808 - 3.3 - 2.1) / 33.242
VARIABLE_OPEX = .18
SHARES = {
    "post_ipo": 12.519801314, "acquisitions_and_matching_issued": .001410845 + .027991850,
    "amazon_note_equivalents": 3.484128662 - 1.936452353, "rsus": 1.026660010 + .047041287,
    "vested_matching": .553441297, "public_benefit_fund_assumed_distributed": .846840960,
}
OPTIONS = 1.774342693
STRIKE = 2.91
# Annual changes at years 1, 5 and 10. Interpolate between anchors and to maturity in year 15.
SCENARIOS = {
    "stress": dict(existing=(.18, -.04, -.02), new=(.18, .12, .07), price=(-.18, -.10, -.03),
                   subscriptions=(.20, .04, .03), efficiency=(.12, .07, .03),
                   research=(.30, .10, .04), fixed=(.16, .06, .04),
                   discount=.135, terminal=.02, variable_capacity=175., usable_share=.65, issue_price=41.50),
    "base": dict(existing=(.65, .18, .045), new=(.27, .13, .055), price=(-.12, -.055, -.015),
                 subscriptions=(.52, .16, .075), efficiency=(.22, .12, .04),
                 research=(.48, .18, .07), fixed=(.28, .14, .06),
                 discount=.115, terminal=.025, variable_capacity=162.5, usable_share=.85, issue_price=83.),
    "upside": dict(existing=(.85, .24, .06), new=(.34, .16, .065), price=(-.09, -.04, -.01),
                   subscriptions=(.70, .22, .08), efficiency=(.27, .15, .045),
                   research=(.58, .22, .09), fixed=(.36, .18, .07),
                   discount=.105, terminal=.03, variable_capacity=150., usable_share=.95, issue_price=124.50),
}
MATURITY = dict(existing=0, new=None, price=0, subscriptions=None, efficiency=0, research=None, fixed=None)


def rate(params, name, year):
    mature = MATURITY[name]
    anchors = list(zip((1, 5, 10, 15), (*params[name], params["terminal"] if mature is None else mature)))
    for (start, a), (end, b) in zip(anchors, anchors[1:]):
        if year <= end:
            return a + (b - a) * (year - start) / (end - start)
    return anchors[-1][1]


def fixed_capacity(year):
    # Months from 1 Oct 2026. Three disclosed buckets end Sep 2027, Dec 2030, Dec 2045.
    start, end = (year - 1) * 12, year * 12
    buckets = [(0, 12, 70.7), (12, 51, 451.6 - 70.7), (51, 231, 900.9 - 451.6)]
    return sum(amount * max(0, min(end, right) - max(start, left)) / (right - left)
               for left, right, amount in buckets)


def project(p):
    # First month bridges two observed run rates. Forecast from October's exit through September.
    units = 100.
    unit_price = 71. * MIX / units
    subscriptions = 71. * (1 - MIX)
    unit_cost = SERVING_RATIO * unit_price
    sub_cost_ratio = SERVING_RATIO
    research = 4 * 9.863 - 71. * SERVING_RATIO
    fixed = 71. * (NONCOMPUTE_RATIO - VARIABLE_OPEX)
    previous_revenue = 4 * 16.956
    rows = []
    for year in range(1, 22):
        term = 11 / 12 if year == 1 else 1.
        bridge = 81 / 71 if year == 1 else 1.
        first_month = (1 - term) * (1 + bridge) / 2
        old_consumption = units * unit_price
        old_serving = units * unit_cost + subscriptions * sub_cost_ratio
        old_subs, old_research, old_fixed = subscriptions, research, fixed
        units *= bridge
        subscriptions *= bridge
        # New workload is a fraction of opening paid volume; existing includes churn and expansion.
        volume_growth = rate(p, "existing", year) + rate(p, "new", year)
        units *= (1 + volume_growth) ** term
        unit_price *= (1 + rate(p, "price", year)) ** term
        unit_cost *= (1 - rate(p, "efficiency", year)) ** term
        subscriptions *= (1 + rate(p, "subscriptions", year)) ** term
        # Subscription revenue is the serving-volume proxy; assumed stable revenue per subscription unit.
        sub_cost_ratio *= (1 - rate(p, "efficiency", year)) ** term
        ending_consumption = units * unit_price
        ending_serving = units * unit_cost + subscriptions * sub_cost_ratio
        consumption = old_consumption * first_month + term * (old_consumption * bridge + ending_consumption) / 2
        sub_revenue = old_subs * first_month + term * (old_subs * bridge + subscriptions) / 2
        serving = old_serving * first_month + term * (old_serving * bridge + ending_serving) / 2
        revenue = consumption + sub_revenue
        research *= 1 + rate(p, "research", year)
        fixed *= 1 + rate(p, "fixed", year)
        nonserving = (old_research + research) / 2
        # Variable-price arrangements are modeled as additional delivered capacity on the same schedule.
        contractual = fixed_capacity(year)
        floor = contractual * (1 + p["variable_capacity"] / 900.9)
        loaded_compute = serving + nonserving
        usable_capacity = floor * p["usable_share"]
        compute_cash = floor + max(0., loaded_compute - usable_capacity)
        noncompute = (fixed + old_fixed) / 2 + VARIABLE_OPEX * revenue
        future_comp = .04 * revenue
        pretax = revenue - compute_cash - noncompute - future_comp
        tax = .24 * max(0, pretax)
        reinvestment = .02 * revenue + .03 * max(0, revenue - previous_revenue)
        fcf = pretax - tax - reinvestment
        rows.append(dict(year_ending=2026 + year, paid_volume_index=units, realized_price_index=100 * unit_price / (71. * MIX / 100),
                         consumption_revenue=consumption, subscription_revenue=sub_revenue, revenue=revenue,
                         serving_compute=serving, other_compute=nonserving, fixed_commitments=contractual,
                         assumed_capacity_floor=floor, usable_capacity=usable_capacity, compute_cash=compute_cash,
                         unused_capacity_cost=max(0., compute_cash - loaded_compute),
                         noncompute_opex=noncompute, future_compensation=future_comp, tax=tax,
                         reinvestment=reinvestment, free_cash_flow=fcf))
        previous_revenue = revenue
    return rows


def value(p):
    rows = project(p)
    r, g = p["discount"], p["terminal"]
    assert r > g
    # FY2047 is a fully mature, commitment-free year; discount the FY2047 perpetuity to FY2046.
    continuation = rows[20]["free_cash_flow"] / (r - g)
    for row in reversed(rows[5:20]):
        continuation = (continuation + row["free_cash_flow"]) / (1 + r)
    cash = 244.6
    shares = sum(SHARES.values())
    raised = 0.
    for row in rows[:5]:
        cash += row["free_cash_flow"]
        funding = max(0., -cash)
        cash += funding
        shares += funding / p["issue_price"]
        raised += funding
        row.update(ending_cash_before_option_exercise=cash, equity_funding=funding,
                   new_financing_shares=funding / p["issue_price"])
    exercise = cash + continuation > shares * STRIKE
    if exercise:
        cash += OPTIONS * STRIKE
        shares += OPTIONS
    exit_price = max(0., (cash + continuation) / shares)
    return dict(current_per_share=exit_price / (1 + r) ** DISCOUNT_YEARS, five_year_per_share=exit_price,
                year5_continuation_value=continuation, year5_cash=cash, year5_diluted_shares=shares,
                funding_raised=raised, options_exercised=exercise, annuals=rows)


def adjust(p, label, amount):
    changed = p.copy()
    if label in ("existing", "new", "price", "efficiency", "research", "subscriptions"):
        first, fifth, tenth = p[label]
        changed[label] = (first + amount, fifth + amount, tenth)
    else:
        changed[label] += amount
    return changed


def build():
    results = {name: value(p) for name, p in SCENARIOS.items()}
    p = SCENARIOS["base"]
    sensitivities = {}
    for label, shift in (("existing", .10), ("new", .10), ("price", .05), ("efficiency", .05),
                         ("research", .10), ("subscriptions", .10), ("discount", .015),
                         ("variable_capacity", 12.5), ("usable_share", .10), ("terminal", .005)):
        sensitivities[label] = {"shift": shift}
        for name, change in (("lower", -shift), ("higher", shift)):
            test = value(adjust(p, label, change))
            sensitivities[label][name] = test["current_per_share"]
    hurdles = {}
    for label, target in (("ipo", 83.), ("december_3_close", 121.04)):
        lo, hi = -.15, .5
        assert value(adjust(p, "existing", lo))["current_per_share"] < target < value(adjust(p, "existing", hi))["current_per_share"]
        for _ in range(50):
            mid = (lo + hi) / 2
            if value(adjust(p, "existing", mid))["current_per_share"] < target:
                lo = mid
            else:
                hi = mid
        hurdle = value(adjust(p, "existing", hi))
        hurdles[label] = dict(reference_price=target, existing_volume_growth_shift=hi,
                             year5_revenue=hurdle["annuals"][4]["revenue"])
    return dict(as_of=AS_OF.isoformat(), target_date=EXIT.isoformat(), units="USD billions and billions of shares, except per-share values",
                starting_share_bridge=SHARES, assumptions=SCENARIOS, scenarios=results,
                base_sensitivities_current_per_share=sensitivities,
                market_price_hurdles=hurdles)


if __name__ == "__main__":
    REPORT.write_text(json.dumps(build(), indent=2, allow_nan=False) + "\n")
