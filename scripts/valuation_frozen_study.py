"""Load one historical study and keep its registered inputs available to its functions."""

import atexit
from pathlib import Path
import runpy
import subprocess
from tempfile import TemporaryDirectory


def load_study(script, module_name):
    checkout = TemporaryDirectory(prefix="amber-company-study-")
    try:
        subprocess.run(["node", str(Path(__file__).with_name("valuation-research-study.mts")), checkout.name],
                       check=True)
        study = Path(checkout.name) / "scripts" / Path(script).name
        namespace = runpy.run_path(str(study), run_name=module_name)
    except BaseException:
        checkout.cleanup()
        raise
    atexit.register(checkout.cleanup)
    return namespace
