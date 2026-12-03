"""Project-only Mnemosyne entry point. No payroll .env or remote providers."""

import os
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parent.parent
STATE = ROOT / ".data" / "mnemosyne"


def configure():
    # Do not inherit provider credentials/settings from another memory setup.
    for name in list(os.environ):
        if name.startswith(("MNEMOSYNE_", "HERMES_")):
            del os.environ[name]
    home = STATE / "home"
    home.mkdir(parents=True, exist_ok=True)
    os.chdir(home)
    os.environ.update({
        "MNEMOSYNE_DATA_DIR": str(STATE / "data"),
        "MNEMOSYNE_HOME": str(home),
        "HERMES_HOME": str(home / "hermes"),
        "MNEMOSYNE_NO_EMBEDDINGS": "1",
        "MNEMOSYNE_EMBEDDINGS_VIA_API": "0",
        "MNEMOSYNE_LLM_ENABLED": "0",
        "MNEMOSYNE_HOST_LLM_ENABLED": "0",
        "MNEMOSYNE_LLM_CONFLICT_DETECTION": "0",
        "MNEMOSYNE_MODALITY_ENABLED": "0",
        "MNEMOSYNE_AUTO_SLEEP_ENABLED": "0",
        "MNEMOSYNE_FORCE_LOCAL": "1",
        "MNEMOSYNE_DEFAULT_SCOPE": "global",
        "MNEMOSYNE_CROSS_SESSION": "1",
        "MNEMOSYNE_WM_TTL_HOURS": "87600",
        "MNEMOSYNE_WM_MAX_ITEMS": "10000",
        "ORT_DISABLE_TELEMETRY": "1",
        "OTEL_SDK_DISABLED": "true",
        "PYTHONIOENCODING": "utf-8",
    })
    # The upstream MCP launcher searches for .env files. An explicit empty
    # file prevents loading the application's or the user's global .env.
    empty_env = home / "empty.env"
    empty_env.touch(exist_ok=True)
    return empty_env


def main():
    command = sys.argv[1] if len(sys.argv) > 1 else "mcp"
    if command not in {"mcp", "store", "recall", "stats"}:
        raise SystemExit("Supported commands: mcp, store, recall, stats")
    empty_env = configure()
    if command == "mcp":
        # Fixed stdio transport; this integration opens no HTTP listener.
        from mnemosyne.mcp_server import run_mcp_server
        run_mcp_server(transport="stdio", env_file=str(empty_env))
    else:
        from mnemosyne.cli import run_cli
        run_cli()


if __name__ == "__main__":
    main()
