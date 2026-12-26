"""Bounded public-file import smoke; no provider job or production writes.

Run with PYTHONPATH=. python scripts/qualify_public_import.py --output /tmp/import-proof
The result explicitly excludes signed destination upload and browser authentication.
"""
import argparse
import json
import os
import shutil
import tempfile
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit

from spawn_clipper.importer import (
    _assert_mp4_header, _duration_ms, _fetch_direct, _fit, _probe, _sha256,
)
from spawn_clipper.policy import classify_import_url


def _evidence_source_url(url):
    """Record only the origin of the source URL in evidence.

    A signed direct-import URL must not leak its credentials into
    evidence.json or stdout; the fetch itself still uses the full URL.
    Credentials are not confined to the query, fragment, or userinfo:
    signed CDN URLs also carry tokens in path segments, matrix
    parameters, and file names, and classify_import_url admits any
    path. No path spelling can be proven credential-free, so the
    recorded source is the origin alone; the evidence bytes, sha256,
    and duration identify the fetched object.
    """
    parts = urlsplit(url)
    # classify_import_url admits the default https port and a trailing
    # root dot, and policy._object_url_key folds both when naming the
    # object a URL points at. Fold them here too, or one source records
    # two evidence identities depending on how its URL was spelled.
    host = (parts.hostname or "").removesuffix(".")
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"
    netloc = host
    port = parts.port
    if port is not None and (parts.scheme, port) not in (("https", 443), ("http", 80)):
        netloc = f"{netloc}:{port}"
    return urlunsplit((parts.scheme, netloc, "", "", ""))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--url", default="https://media.w3.org/2010/05/sintel/trailer.mp4")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    classification = classify_import_url(args.url)
    if classification[0] != "direct":
        parser.error("This bounded smoke qualifies public direct files only")
    with tempfile.TemporaryDirectory(prefix="spawn-import-proof-") as directory:
        root = Path(directory)
        fetched = _fetch_direct(args.url, root / "download")
        output = _fit(fetched, root, 134217728, 1800000)
        _assert_mp4_header(output)
        args.output.mkdir(parents=True, exist_ok=True)
        # Publish through staging files in the destination directory.
        # Copying straight over imported.mp4 truncates the previous proof
        # first, so a copy or evidence write that fails midway (disk full,
        # interrupted run) leaves a corrupt mp4 beside evidence describing
        # the old one. Staging plus os.replace keeps the previous pair
        # intact until both new files are complete, and the evidence digest
        # is taken from the staged copy about to be delivered rather than
        # the fitted temp file, so it describes the delivered bytes.
        staged = []
        try:
            with tempfile.NamedTemporaryFile(
                dir=args.output, prefix=".imported-", suffix=".tmp", delete=False
            ) as handle:
                staged_mp4 = Path(handle.name)
            staged.append(staged_mp4)
            shutil.copyfile(output, staged_mp4)
            evidence = {
                "source_url": _evidence_source_url(args.url),
                "classification": classification,
                "bytes": staged_mp4.stat().st_size,
                "sha256": _sha256(staged_mp4),
                "duration_ms": _duration_ms(_probe(staged_mp4)),
                "boundary": "Actual public HTTPS fetch with DNS pinning and production fit/header/digest; signed destination upload and authentication not exercised",
            }
            with tempfile.NamedTemporaryFile(
                dir=args.output, prefix=".evidence-", suffix=".tmp",
                mode="w", encoding="utf-8", delete=False,
            ) as handle:
                staged_evidence = Path(handle.name)
                handle.write(json.dumps(evidence, indent=2))
            staged.append(staged_evidence)
            # NamedTemporaryFile creates 0600 files; the proof is meant to be
            # read back and shared, as the directly copied files were.
            staged_mp4.chmod(0o644)
            staged_evidence.chmod(0o644)
            os.replace(staged_mp4, args.output / "imported.mp4")
            os.replace(staged_evidence, args.output / "evidence.json")
        finally:
            for path in staged:
                path.unlink(missing_ok=True)
        print(json.dumps(evidence))


if __name__ == "__main__":
    main()

