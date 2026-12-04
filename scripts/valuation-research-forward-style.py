"""Freeze and evaluate operating-company valuation styles before their terminal closes."""

from pathlib import Path
import runpy

load_study = runpy.run_path(str(Path(__file__).with_name("valuation_frozen_study.py")))["load_study"]
globals().update(load_study(__file__, __name__))
