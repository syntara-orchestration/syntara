"""Ensure Claude's project skills link to the canonical agent skills."""

import os
import sys
from pathlib import Path


def main() -> int:
    """Check that every canonical skill has one matching Claude symlink."""
    repo_root = Path(__file__).resolve().parents[2]
    agent_skills_dir = repo_root / ".agents" / "skills"
    claude_skills_dir = repo_root / ".claude" / "skills"
    errors: list[str] = []

    if not agent_skills_dir.is_dir():
        print(f"Missing canonical skills directory: {agent_skills_dir}", file=sys.stderr)
        return 1
    if not claude_skills_dir.is_dir():
        print(f"Missing Claude skills directory: {claude_skills_dir}", file=sys.stderr)
        return 1

    skill_dirs = {
        path.name: path
        for path in agent_skills_dir.iterdir()
        if path.is_dir() and (path / "SKILL.md").is_file()
    }
    claude_entries = {path.name: path for path in claude_skills_dir.iterdir()}

    for name, source in sorted(skill_dirs.items()):
        link = claude_entries.get(name)
        if link is None:
            errors.append(f"Missing Claude skill symlink: {claude_skills_dir / name}")
            continue
        if not link.is_symlink():
            errors.append(f"Claude skill entry is not a symlink: {link.relative_to(repo_root)}")
            continue

        expected_target = Path(os.path.relpath(source, start=claude_skills_dir))
        actual_target = Path(os.readlink(link))
        if actual_target.is_absolute() or actual_target != expected_target:
            errors.append(
                f"{link.relative_to(repo_root)} must link to {expected_target.as_posix()}, "
                f"found {actual_target.as_posix()}"
            )
            continue

        try:
            resolved_target = link.resolve(strict=True)
        except (OSError, RuntimeError):
            errors.append(f"Broken Claude skill symlink: {link.relative_to(repo_root)}")
            continue
        if resolved_target != source.resolve(strict=True):
            errors.append(f"Claude skill symlink resolves to the wrong source: {link.relative_to(repo_root)}")

    for name, entry in sorted(claude_entries.items()):
        if name not in skill_dirs:
            errors.append(f"Claude skill link has no canonical skill: {entry.relative_to(repo_root)}")

    if errors:
        print("Claude skill link check failed:", file=sys.stderr)
        for error in errors:
            print(f"- {error}", file=sys.stderr)
        return 1

    print(f"Verified {len(skill_dirs)} Claude skill symlinks to .agents/skills.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
