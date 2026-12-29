"""Isolated SDK launcher. Only the selected environment reaches Claude."""

from __future__ import annotations

import json
import os
import sys

if __name__ == "__main__":
    os.setsid()
    # The SDK merges the parent environment into its own. This process runs
    # with -I -S and receives only variable *names* on the command line.
    names = json.loads(sys.argv[1])
    env = {key: os.environ[key] for key in names if key in os.environ}
    os.execve(sys.argv[2], sys.argv[2:], env)
