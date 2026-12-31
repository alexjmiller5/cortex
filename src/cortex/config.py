"""Settings from the environment (CORTEX_*), resolved when a command starts."""

import json
import os
import re
import subprocess
from pathlib import Path

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict

APP = "cortex"
PROXY_HEADERS_COMMAND_TIMEOUT = 5


def default_state_dir() -> Path:
    return Path(os.environ.get("XDG_STATE_HOME") or Path.home() / ".local/state") / APP


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="CORTEX_")

    # client side: where the agent's CLI sends reviews
    url: str = "http://127.0.0.1:7071"
    proxy_headers: dict[str, str] = Field(default_factory=dict, repr=False)
    # Delay argv parsing until a client needs it, so an explicit direct map takes precedence.
    proxy_headers_command: str | None = Field(default=None, repr=False)
    # a shell command `publish` runs after publishing, with CORTEX_REVIEW_ID and
    # CORTEX_REVIEW_URL set (e.g. something that wakes the agent on Done)
    publish_hook: str | None = None
    # a shell command `close` runs after closing, with CORTEX_REVIEW_ID set
    close_hook: str | None = None
    # an opaque label `publish` stores with the review; the server sends it back in the
    # notice when the review is finished
    reply_to: str | None = None
    # JSON argv whose first output line is the label when reply_to is not set; a failure means none
    reply_to_command: str | None = None
    # server side
    bind: str = "127.0.0.1"
    port: int = Field(default=7071, ge=1, le=65535)
    state_dir: Path = Field(default_factory=default_state_dir)
    # where the server POSTs {"key": id, "to": reply_to} when a review is finished
    notify_url: str | None = None
    notify_token: str = Field(default="", repr=False)
    # lifecycle (also the CLI defaults)
    stale_days: int = 7
    purge_days: int = 30

    def reply_label(self) -> str | None:
        if self.reply_to or not self.reply_to_command:
            return self.reply_to
        try:
            argv = json.loads(self.reply_to_command)
            if not (isinstance(argv, list) and argv and all(isinstance(a, str) for a in argv)):
                return None
            lines = subprocess.run(
                argv,
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                timeout=10,
                check=True,
            ).stdout.splitlines()
        except (ValueError, OSError, subprocess.SubprocessError):
            return None
        return (lines[0].strip() if lines else "") or None

    def request_headers(self) -> dict[str, str]:
        if "proxy_headers" in self.model_fields_set or self.proxy_headers_command is None:
            return self.proxy_headers
        try:
            argv = json.loads(self.proxy_headers_command)
            if not (
                isinstance(argv, list)
                and argv
                and all(isinstance(arg, str) for arg in argv)
                and argv[0]
            ):
                raise ValueError
            output = subprocess.run(
                argv,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                timeout=PROXY_HEADERS_COMMAND_TIMEOUT,
                check=True,
            ).stdout
            headers = json.loads(output)
            if (
                not isinstance(headers, dict)
                or not headers
                or any(
                    not re.fullmatch(r"[!#$%&'*+.^_`|~0-9A-Za-z-]+", name)
                    or not isinstance(value, str)
                    or value.strip(" \t") != value
                    or not re.fullmatch(r"[\t -~]*", value)
                    for name, value in headers.items()
                )
            ):
                raise ValueError
        except (OSError, ValueError, RecursionError, subprocess.SubprocessError):
            raise SystemExit("cortex: proxy headers command failed") from None
        return headers
