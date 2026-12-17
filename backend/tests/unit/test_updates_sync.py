import json
from pathlib import Path

from src.api.v1.updates import sync_builtin_updates_if_changed


def _write_bundle(root: Path, bundle_name: str, content: str) -> None:
    bundle_rel = f"_expo/static/js/android/{bundle_name}"
    bundle_path = root / bundle_rel
    bundle_path.parent.mkdir(parents=True, exist_ok=True)
    bundle_path.write_text(content, encoding="utf-8")

    assets_dir = root / "assets"
    assets_dir.mkdir(parents=True, exist_ok=True)
    (assets_dir / "icon.png").write_bytes(b"png")

    meta = {
        "version": 0,
        "bundler": "metro",
        "fileMetadata": {
            "android": {
                "bundle": bundle_rel,
                "assets": [{"path": "assets/icon", "ext": "png"}],
            }
        },
    }
    (root / "metadata.json").write_text(json.dumps(meta), encoding="utf-8")


def test_sync_builtin_updates_seeds_volume_and_preserves_publish_until_builtin_changes(tmp_path: Path):
    builtin_dir = tmp_path / "builtin"
    target_dir = tmp_path / "volume"
    target_dir.mkdir()

    # Existing stale bundle on persistent volume (simulating pre-fix Azure volume)
    _write_bundle(target_dir, "entry-old.hbc", "old")
    # New Git-baked bundle in image
    _write_bundle(builtin_dir, "entry-git-v1.hbc", "git-v1")

    assert sync_builtin_updates_if_changed(builtin_dir, target_dir) is True
    assert (target_dir / "_expo/static/js/android/entry-git-v1.hbc").exists()
    assert not (target_dir / "_expo/static/js/android/entry-old.hbc").exists()

    # Simulate an instant /publish hotfix uploaded directly to target_dir
    _write_bundle(target_dir, "entry-hotfix.hbc", "hotfix")
    # Container restart with same builtin_dir must NOT clobber the hotfix
    assert sync_builtin_updates_if_changed(builtin_dir, target_dir) is False
    assert (target_dir / "_expo/static/js/android/entry-hotfix.hbc").exists()

    # New Git commit ships a newer builtin bundle -> must sync into target_dir
    (builtin_dir / "_expo/static/js/android/entry-git-v1.hbc").unlink()
    _write_bundle(builtin_dir, "entry-git-v2.hbc", "git-v2")
    assert sync_builtin_updates_if_changed(builtin_dir, target_dir) is True
    assert (target_dir / "_expo/static/js/android/entry-git-v2.hbc").exists()
    assert not (target_dir / "_expo/static/js/android/entry-hotfix.hbc").exists()


def test_sync_builtin_updates_noop_when_same_directory(tmp_path: Path):
    _write_bundle(tmp_path, "entry-local.hbc", "local")
    assert sync_builtin_updates_if_changed(tmp_path, tmp_path) is False
    assert (tmp_path / "_expo/static/js/android/entry-local.hbc").exists()
