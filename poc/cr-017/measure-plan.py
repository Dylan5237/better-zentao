"""Run the service comparison against the task-owned ZenTao lab."""

import argparse
import json
import os
from pathlib import Path
import subprocess
import sys


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bridge_port_file", type=Path)
    parser.add_argument("--samples", type=int, default=30, choices=range(1, 51), metavar="1..50")
    args = parser.parse_args()

    here = Path(__file__).resolve().parent
    sys.path.insert(0, str(here / "connector"))
    import bridge
    import lab

    url = lab.base_url()
    env = dict(os.environ,
               CR017_LAB_URL=url,
               CR017_LAB_ACTOR=lab.EMPLOYEE,
               CR017_LAB_TOKEN=lab.login(url),
               CR017_LAB_DB=json.dumps(bridge.reader_config(args.bridge_port_file)),
               CR017_SAMPLES=str(args.samples))
    result = subprocess.run(
        ["node", "--experimental-transform-types", str(here / "live-plan.ts")],
        env=env,
    )
    return result.returncode


if __name__ == "__main__":
    raise SystemExit(main())
