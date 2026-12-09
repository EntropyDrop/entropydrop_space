#!/usr/bin/env python3
"""
Development-only Space Market publisher for the Skyweave Autonomous Construction Fleet.

HARD SAFETY GUARD:
  - Strictly refuses to run unless settings.ENVIRONMENT is in {"dev", "development", "local"}
    AND the public API URL / database URL do NOT point to production (`space.entropydrop.com`
    or database name `space`).
  - Uses Space's real canonical decode/validate/publish pipeline (`routers.space_market`).
  - Idempotent: if an identical canonical digest is already published in the dev Market,
    reports the existing resource_id cleanly without duplicating or touching production.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
from pathlib import Path
from urllib.parse import urlparse


ALLOWED_DEV_ENVIRONMENTS = {"dev", "development", "local"}


def assert_development_only(settings) -> None:
    env = str(getattr(settings, "ENVIRONMENT", "") or "").strip().lower()
    if env not in ALLOWED_DEV_ENVIRONMENTS:
        raise RuntimeError(
            f"REFUSED: publish_dev_market.py is development-only, but ENVIRONMENT={env!r}"
        )

    public_url = str(getattr(settings, "SPACE_PUBLIC_API_URL", "") or "").strip().lower()
    if "space.entropydrop.com" in public_url and "space-dev" not in public_url:
        raise RuntimeError(
            f"REFUSED: SPACE_PUBLIC_API_URL looks like production: {public_url!r}"
        )

    db_url = str(getattr(settings, "DATABASE_URL", "") or "").strip()
    if db_url:
        db_name = urlparse(db_url).path.lstrip("/").lower()
        if db_name == "space":
            raise RuntimeError(
                "REFUSED: DATABASE_URL targets production database 'space' instead of 'space_dev'."
            )


def load_pb_files(pb_dir: Path) -> list[Path]:
    manifest_path = pb_dir / "manifest.json"
    if manifest_path.exists():
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        return [pb_dir / entry["file"] for entry in manifest["drones"]]
    files = sorted(pb_dir.glob("skyweave-drone-*.pb"))
    if not files:
        raise FileNotFoundError(f"No skyweave-drone-*.pb files found in {pb_dir}")
    return files


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Validate and (optionally) publish Skyweave construction drones to the DEV Space Market only."
    )
    parser.add_argument("--pb-dir", required=True, help="Directory containing skyweave-drone-*.pb files.")
    parser.add_argument(
        "--publisher-user-id",
        default="V9P6GU9AXBPG2C73",
        help="Dev user id owning the published Market items (default: dev 'test' user).",
    )
    parser.add_argument(
        "--validate-only",
        action="store_true",
        help="Validate canonical protobuf schemas via space_market without writing to DB/object storage.",
    )
    parser.add_argument(
        "--replace-existing-by-name",
        action="store_true",
        help="In dev only, delete older dev Market entries with the exact same name before publishing updated versions.",
    )
    args = parser.parse_args()

    pb_dir = Path(args.pb_dir).resolve()
    pb_files = load_pb_files(pb_dir)

    # Import Space server modules (works both locally from server/ and inside entropydrop-space-dev-api /app)
    if os.getcwd() not in sys.path:
        sys.path.insert(0, os.getcwd())
    from config import settings
    from routers import space_market as sm
    from space.inventory_codec import decode_inventory_resource, encode_inventory_resource

    if args.validate_only:
        summary = []
        for path in pb_files:
            raw = path.read_bytes()
            kind, decoded = decode_inventory_resource(raw)
            canonical = sm.validate_inventory_resource_payload(kind, decoded)
            reencoded = encode_inventory_resource(kind, canonical)
            digest = sm.market_content_digest(kind, canonical).hex()
            if raw != reencoded:
                raise ValueError(f"{path.name}: non-canonical bytes vs Python encoder")
            summary.append({
                "file": path.name,
                "kind": kind,
                "name": canonical.get("name"),
                "bytes": len(reencoded),
                "digest": digest,
                "sha256": hashlib.sha256(reencoded).hexdigest(),
            })
        print(json.dumps({"validated": True, "count": len(summary), "items": summary}, indent=2))
        return 0

    # Strict development-only gate before touching any DB or object store
    assert_development_only(settings)

    from fastapi import HTTPException
    from space.database import SessionLocal
    from space import models

    db = SessionLocal()
    try:
        user = db.query(models.User).filter(models.User.id == args.publisher_user_id).first()
        if user is None:
            raise RuntimeError(f"Dev publisher user {args.publisher_user_id!r} not found in space_dev.")

        results = []
        for path in pb_files:
            raw = path.read_bytes()
            kind, decoded = decode_inventory_resource(raw)
            canonical = sm.validate_inventory_resource_payload(kind, decoded)
            name = canonical.get("name")
            digest = sm.market_content_digest(kind, canonical)

            existing_same_digest = (
                db.query(models.SpaceMarketResource)
                .filter(models.SpaceMarketResource.content_digest == digest)
                .first()
            )
            if existing_same_digest is not None:
                results.append({
                    "status": "already_published",
                    "id": existing_same_digest.id,
                    "name": existing_same_digest.name,
                    "kind": existing_same_digest.kind,
                    "size_bytes": existing_same_digest.size_bytes,
                    "block_count": existing_same_digest.block_count,
                    "node_count": existing_same_digest.node_count,
                    "script_count": existing_same_digest.script_count,
                    "digest": bytes(existing_same_digest.content_digest).hex(),
                })
                continue

            if args.replace_existing_by_name and name:
                stale_rows = (
                    db.query(models.SpaceMarketResource)
                    .filter(models.SpaceMarketResource.name == name)
                    .all()
                )
                for stale in stale_rows:
                    stale_key = stale.object_key
                    db.delete(stale)
                    db.commit()
                    if stale_key:
                        sm._cleanup_unreferenced_market_object(db, stale_key)

            try:
                published = sm._publish_market_resource(db, user, raw)
                res = published["resource"]
                results.append({
                    "status": "published",
                    "id": res["id"],
                    "name": res["name"],
                    "kind": res["kind"],
                    "size_bytes": res["size_bytes"],
                    "block_count": res["block_count"],
                    "node_count": res["node_count"],
                    "script_count": res["script_count"],
                    "digest": res["digest"],
                })
            except HTTPException as exc:
                raise RuntimeError(f"Failed publishing {path.name}: HTTP {exc.status_code} {exc.detail}") from exc

        print(
            json.dumps(
                {
                    "environment": settings.ENVIRONMENT,
                    "publisher_user_id": user.id,
                    "publisher_username": user.username,
                    "count": len(results),
                    "items": results,
                },
                indent=2,
            )
        )
        return 0
    finally:
        db.close()


if __name__ == "__main__":
    sys.exit(main())
