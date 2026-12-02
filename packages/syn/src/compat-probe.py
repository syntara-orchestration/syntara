"""Report facts about a Syntara checkout for syn's compatibility check.

Run inside the checkout's own environment (normally `uv run --no-sync python`).
Reads a JSON request from stdin and writes one JSON object to the path in
argv[1]. It imports the settings class and locates modules; it never
instantiates settings, starts services or reads secrets. Application output
during imports goes to stderr so it cannot be mistaken for the result.
"""

import contextlib
import importlib
import importlib.util
import json
import sys


def write(path, payload):
    with open(path, "w", encoding="utf-8") as handle:
        json.dump(payload, handle)


def failure(path, stage, message):
    write(path, {"status": "error", "schemaVersion": 1, "stage": stage, "message": str(message)[:2000]})


def module_found(name):
    try:
        return importlib.util.find_spec(name) is not None
    except Exception:  # A broken parent package means the module cannot be launched.
        return False


def alias_names(alias):
    """Environment names for a str, AliasChoices or AliasPath alias (an AliasPath reads its first element)."""
    if alias is None:
        return []
    if isinstance(alias, str):
        return [alias]
    choices = getattr(alias, "choices", None)
    if isinstance(choices, (list, tuple)):
        return [name for choice in choices for name in alias_names(choice)]
    path = getattr(alias, "path", None)
    if isinstance(path, (list, tuple)) and path and isinstance(path[0], str):
        return [path[0]]
    return []


def settings_variables(settings_class):
    fields = getattr(settings_class, "model_fields", None)
    config = getattr(settings_class, "model_config", None)
    if not isinstance(fields, dict) or not isinstance(config, dict):
        raise TypeError("settings class has no pydantic model_fields/model_config")
    prefix = config.get("env_prefix") or ""
    names = set()
    for field_name, field in fields.items():
        # pydantic-settings reads an aliased field only under its alias, without env_prefix.
        aliases = alias_names(getattr(field, "validation_alias", None)) or alias_names(getattr(field, "alias", None))
        if aliases:
            names.update(alias.upper() for alias in aliases)
        else:
            names.add(f"{prefix}{field_name}".upper())
    return sorted(name for name in names if name.replace("_", "").isalnum() and name[:1].isalpha())


def main():
    if len(sys.argv) != 2:
        print("usage: compat-probe.py OUTPUT_PATH < request.json", file=sys.stderr)
        return 64
    output = sys.argv[1]
    try:
        request = json.load(sys.stdin)
        modules = request["modules"]
        module_path, class_name = request["settingsClass"].split(":", 1)
        if not isinstance(modules, list) or not all(isinstance(name, str) for name in modules):
            raise ValueError("modules must be a list of strings")
    except Exception as error:
        failure(output, "arguments", error)
        return 0

    with contextlib.redirect_stdout(sys.stderr):
        found = [{"name": name, "found": module_found(name)} for name in modules]
        try:
            settings_class = getattr(importlib.import_module(module_path), class_name)
        except Exception as error:
            failure(output, "settings-import", f"{type(error).__name__}: {error}")
            return 0
        try:
            variables = settings_variables(settings_class)
        except Exception as error:
            failure(output, "settings-shape", f"{type(error).__name__}: {error}")
            return 0

    write(output, {"status": "ok", "schemaVersion": 1, "modules": found, "settingsVariables": variables})
    return 0


if __name__ == "__main__":
    sys.exit(main())
