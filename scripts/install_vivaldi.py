"""Register Vivaldi's existing profile: helper + verified GPU flags, no restart."""

import argparse
import json
import os
import shlex
from pathlib import Path

from scripts.browser_config import VIDEO_FLAGS
from scripts.browser_helper import install, uninstall

ROOT = Path(__file__).resolve().parents[1]


def updated_flags(original):
    lines = original.splitlines()

    def setting(name, values, merge=False):
        found, prior = [], []
        for i, line in enumerate(lines):
            tokens = shlex.split(line, comments=True)
            if not any(token.startswith(name + "=") for token in tokens):
                continue
            if len(tokens) != 1 or not tokens[0].startswith(name + "="):
                raise ValueError(
                    "Complex Vivaldi flags file; add the documented flags manually."
                )
            found.append(i)
            prior.extend(tokens[0].split("=", 1)[1].split(","))
        combined = list(dict.fromkeys((prior if merge else []) + values))
        entry = shlex.quote(name + "=" + ",".join(combined))
        if found:
            lines[found[0]] = entry
            for i in reversed(found[1:]):
                del lines[i]
        else:
            lines.append(entry)

    for flag in VIDEO_FLAGS:
        name, _, value = flag.partition("=")
        if not value:
            if name not in [line.strip() for line in lines]:
                lines.append(name)
        elif name == "--enable-features":
            setting(name, value.split(","), merge=True)
        else:
            setting(name, [value])
    return "\n".join(lines) + "\n"


def profile_root():
    config = Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config"))
    return config / "vivaldi"


def flags_path():
    config = Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config"))
    return config / "vivaldi-stable.conf"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--remove",
        action="store_true",
        help="Remove this clone's Vivaldi registration and restore flags if unchanged",
    )
    args = parser.parse_args()
    profile = profile_root()
    flags = flags_path()
    record = ROOT / ".state/vivaldi-integration.json"
    if args.remove:
        if record.exists():
            saved = json.loads(record.read_text())
            flags = Path(saved["path"])
            if flags.exists() and flags.read_text() == saved["after"]:
                if saved["existed"]:
                    flags.write_text(saved["before"])
                else:
                    flags.unlink()
            elif flags.exists():
                print(
                    "Vivaldi flags changed after installation; preserving your edits."
                )
            record.unlink()
        uninstall(profile)
        print(
            "Vivaldi helper registration removed. Fully quit and reopen Vivaldi, then remove the extension if still listed."
        )
        return
    if not (profile / "Default").is_dir():
        raise SystemExit(
            "No existing Vivaldi profile at "
            + str(profile)
            + "; open Vivaldi once or set XDG_CONFIG_HOME."
        )
    if record.exists():
        saved = json.loads(record.read_text())
        if flags.exists() and flags.read_text() == saved["after"]:
            # Keep the first recovery record; a repeat install must not
            # overwrite the original `before` with the already-modified flags.
            install(profile)
            print("Vivaldi integration already configured; flags unchanged.")
            return
        raise SystemExit(
            "Vivaldi flags changed since installation. Preserve your changes; "
            "remove the previous integration first or use manual setup."
        )
    existed = flags.exists()
    before = flags.read_text() if existed else ""
    after = updated_flags(before)
    record.parent.mkdir(exist_ok=True)
    record.touch(mode=0o600)
    record.write_text(
        json.dumps(
            {
                "path": str(flags),
                "existed": existed,
                "before": before,
                "after": after,
                "profile": str(profile),
            },
            indent=2,
        )
        + "\n"
    )
    record.chmod(0o600)
    flags.write_text(after)
    if not existed:
        flags.chmod(0o600)
    install(profile)
    print("Vivaldi is registered in your existing profile; no new profile was created.")
    print(
        "Fully quit Vivaldi (not an in-app restart) and reopen it once so the GPU flags load."
    )


if __name__ == "__main__":
    main()
