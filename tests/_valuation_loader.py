"""Cached loader for hyphenated Python scripts in scripts/."""
from functools import lru_cache
from pathlib import Path
import runpy

ROOT = Path(__file__).resolve().parents[1]
SCRIPTS = ROOT / "scripts"


@lru_cache(maxsize=None)
def load_script(filename: str) -> dict:
    return runpy.run_path(str(SCRIPTS / filename))
