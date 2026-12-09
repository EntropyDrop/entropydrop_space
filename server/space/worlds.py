"""Stable world selectors shared by browser bootstrap and external agents."""
from dataclasses import dataclass

from config import settings

DEFAULT_WORLD_PLAYER_CAPACITY = 32
SKYWEAVE_TERRAIN_GENERATOR_VERSION = 14
ATOMS_TERRAIN_GENERATOR_VERSION = 15
ATOMIC_TERRAIN_GENERATOR_VERSION = 16


def world_player_capacity(stored_capacity: int = DEFAULT_WORLD_PLAYER_CAPACITY) -> int:
    dev_capacity = settings.SPACE_DEV_MAX_ONLINE_PLAYERS
    if dev_capacity is not None and settings.ENVIRONMENT.strip().lower() in {"dev", "development", "local"}:
        return dev_capacity
    return max(1, min(DEFAULT_WORLD_PLAYER_CAPACITY, stored_capacity))


@dataclass(frozen=True)
class WorldSpec:
    slug: str
    id: str
    name: str
    seed: int
    terrain_generator_version: int
    is_default: bool = False


def configured_worlds(*, include_unavailable=False) -> tuple[WorldSpec, ...]:
    nature = WorldSpec("nature", settings.SPACE_DEFAULT_WORLD_ID, "Nature",
                       settings.SPACE_WORLD_SEED, 1, settings.SPACE_DEFAULT_WORLD_SLUG == "nature")
    worlds = (nature, *(
        WorldSpec(slug, getattr(settings, f"SPACE_{key}_WORLD_ID"), name,
                  getattr(settings, f"SPACE_{key}_WORLD_SEED"), version,
                  settings.SPACE_DEFAULT_WORLD_SLUG == slug)
        for slug, key, name, version in (
            ("copper-metropolis", "COPPER_METROPOLIS", "Copper Metropolis", 2),
            ("aether-archipelago", "AETHER_ARCHIPELAGO", "Aether Archipelago", 3),
            ("colossus-harbor", "COLOSSUS_HARBOR", "Colossus Harbor", 4),
            ("titan-canyon", "TITAN_CANYON", "Titan Canyon", 5),
            ("astral-foundry", "ASTRAL_FOUNDRY", "Astral Foundry", 6),
            ("brutalist-dusk", "BRUTALIST_DUSK", "Brutalist Dusk", 7),
            ("mixed", "MIXED", "Mixed", 8),
            ("skyweave", "SKYWEAVE", "Skyweave", SKYWEAVE_TERRAIN_GENERATOR_VERSION),
            ("atoms", "ATOMS", "Atoms", ATOMS_TERRAIN_GENERATOR_VERSION),
            ("atomic", "ATOMIC", "Atomic", ATOMIC_TERRAIN_GENERATOR_VERSION),
        )
    ))
    if not include_unavailable and settings.ENVIRONMENT.lower() not in {"dev", "development", "local", "test", "testing"}:
        worlds = tuple(world for world in worlds if world.slug in {
            "nature", "copper-metropolis", "aether-archipelago"})
    if sum(world.is_default for world in worlds) != 1:
        raise RuntimeError("SPACE_DEFAULT_WORLD_SLUG must select an available world")
    return worlds


def default_world_spec() -> WorldSpec:
    return next(world for world in configured_worlds() if world.is_default)


def find_world_spec(selector: str | None, *, include_unavailable=False) -> WorldSpec | None:
    requested = (selector or "").strip().lower()
    if requested in {"", "default"}:
        requested = settings.SPACE_DEFAULT_WORLD_SLUG
    return next((world for world in configured_worlds(include_unavailable=include_unavailable)
                 if requested in {world.slug, world.id.lower()}), None)


def world_identity(world_id: str) -> dict:
    spec = find_world_spec(world_id, include_unavailable=True)
    return {"slug": spec.slug if spec else None, "is_default": bool(spec and spec.is_default)}


def world_display_name(world) -> str:
    if str(world.id) == settings.SPACE_DEFAULT_WORLD_ID and world.name == "EntropyDrop Space":
        return "Nature"
    return world.name
