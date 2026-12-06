import math
from copy import deepcopy

import pytest

from space.contracts import inventory_pb2
from space.contracts import inventory_v6_pb2
from space.inventory_codec import (
    InventoryCodecError,
    decode_inventory_resource,
    encode_inventory_resource,
    inventory_content_digest,
)
from space.inventory_v6 import convert_v6_inventory_resource
from space.inventory_v7 import convert_v7_inventory_resource


CROSS_LANGUAGE_BLOCKSET_HEX = "080852190a0543726f7373121008011004200128043003380240b4d64a"
CROSS_LANGUAGE_ITEM_HEX = (
    "08086a400a076669787475726512054d697865641a0c0a0442617365120410014001"
    "2220121e0a04726f6f741a00220240024a0909000000000000004062054d6f746f72"
)
CROSS_LANGUAGE_CANONICAL_ENTITY_HEX = (
    "08085a5712290a05776f726c641a002202400142070a01421a020801"
    "420a0a04726f6f741a02080162054f726465721a0f0a014122014261cdccccccccccec3f1a190a017a1a05776f"
    "726c642204726f6f7461cdccccccccccec3f"
)
# The same resources as written by the previous inventory v6 release.
LEGACY_V6_BLOCKSET_HEX = "080652150a0543726f7373120c08011004209d012d34ab1200"
LEGACY_V6_CANONICAL_ENTITY_HEX = (
    "08065a5a122c0a05776f726c641a0022052d0100000042070a01421a020801"
    "420a0a04726f6f741a02080162054f726465721a0f0a014122014261cdccccccccccec3f1a190a017a1a05776f"
    "726c642204726f6f7461cdccccccccccec3f"
)


def test_inventory_protobuf_matches_the_frontend_deterministic_wire_fixture():
    canonical = {
        "type": "space-blockset",
        "version": 8,
        "name": "Cross",
        "blocks": [{
            "dx": -1,
            "dy": 2,
            "dz": 0,
            "mx": 4,
            "my": 3,
            "mz": 2,
            "block": 1,
            "color": 0x12AB34,
        }],
    }
    encoded = encode_inventory_resource("blockset", canonical)
    assert encoded.hex() == CROSS_LANGUAGE_BLOCKSET_HEX
    kind, decoded = decode_inventory_resource(bytes.fromhex(CROSS_LANGUAGE_BLOCKSET_HEX))
    assert kind == "blockset"
    assert decoded == canonical


def test_item_round_trip_matches_frontend_and_keeps_original_entity_structure():
    encoded = bytes.fromhex(CROSS_LANGUAGE_ITEM_HEX)
    kind, item = decode_inventory_resource(encoded)
    assert kind == "item"
    assert item["id"] == "fixture"
    assert item["blockSet"]["blocks"][0]["dy"] == -1
    assert item["entityList"][0]["root"]["localPosition"] == [2, 0, 0]
    assert encode_inventory_resource(kind, item) == encoded
    original_digest = inventory_content_digest(kind, item)
    item["id"] = "copied-template"
    item["name"] = "Renamed"
    item["blockSet"]["name"] = "Renamed base"
    item["entityList"][0]["root"]["name"] = "Renamed motor"
    assert inventory_content_digest(kind, item) == original_digest
    item["entityList"][0]["root"]["localPosition"] = [3, 0, 0]
    assert inventory_content_digest(kind, item) != original_digest


def test_item_optional_block_set_and_repeated_local_ids():
    _, item = decode_inventory_resource(bytes.fromhex(CROSS_LANGUAGE_ITEM_HEX))
    item.pop("blockSet")
    item["entityList"].append(deepcopy(item["entityList"][0]))
    kind, decoded = decode_inventory_resource(encode_inventory_resource("item", item))
    assert kind == "item"
    assert "blockSet" not in decoded
    assert [entity["root"]["id"] for entity in decoded["entityList"]] == ["root", "root"]
    empty_static = {**item, "blockSet": {"type": "space-blockset", "version": 8, "name": "", "blocks": []}}
    assert encode_inventory_resource("item", empty_static) == encode_inventory_resource("item", item)
    item["id"] = ""
    with pytest.raises(InventoryCodecError, match="template id"):
        encode_inventory_resource("item", item)


def test_item_canonical_root_pose_omits_identity_and_normalizes_quaternion_sign():
    _, item = decode_inventory_resource(bytes.fromhex(CROSS_LANGUAGE_ITEM_HEX))
    root = item["entityList"][0]["root"]
    root.pop("localPosition")
    identity = encode_inventory_resource("item", item)
    root["localPosition"] = [0, 0, 0]
    root["localRotation"] = [0, 0, 0, -1]
    assert encode_inventory_resource("item", item) == identity
    root["localRotation"] = [0, 1, 0, 0]
    half_turn = encode_inventory_resource("item", item)
    root["localRotation"] = [0, -1, 0, 0]
    assert encode_inventory_resource("item", item) == half_turn
    assert half_turn != identity


def test_inventory_entity_matches_the_frontend_canonical_order_fixture():
    canonical = {
        "type": "space-entity",
        "version": 8,
        "root": {
            "name": "Order",
            "id": "world",
            "body": {"type": "dynamic"},
            "blocks": [{"dx": 0, "dy": 0, "dz": 0, "block": 1, "color": 1}],
            "seats": [],
            "children": [
                {
                    "id": "root",
                    "body": {"type": "kinematic"},
                    "blocks": [],
                    "seats": [],
                    "children": [],
                },
                {
                    "id": "B",
                    "body": {"type": "kinematic"},
                    "blocks": [],
                    "seats": [],
                    "children": [],
                },
            ],
        },
        "constraints": [
            {"id": "z", "type": "point", "bodyA": "world", "bodyB": "root", "stiffness": 0.9},
            {"id": "A", "type": "point", "bodyA": None, "bodyB": "B", "stiffness": 0.9},
        ],
    }
    encoded = encode_inventory_resource("entity", canonical)
    digest = inventory_content_digest("entity", canonical)
    assert encoded.hex() == CROSS_LANGUAGE_CANONICAL_ENTITY_HEX
    kind, decoded = decode_inventory_resource(encoded)
    assert kind == "entity"
    assert decoded["root"]["id"] == "world"
    assert decoded["root"]["children"][1]["id"] == "root"
    assert decoded["constraints"][0]["bodyA"] is None
    assert decoded["constraints"][1]["bodyA"] == "world"

    canonical["root"]["children"].reverse()
    canonical["constraints"].reverse()
    assert encode_inventory_resource("entity", canonical) == encoded
    assert inventory_content_digest("entity", canonical) == digest


def test_inventory_decoder_normalizes_component_and_constraint_order_by_id():
    resource = inventory_pb2.InventoryResource(schema_version=8)
    resource.entity.root.name = "Wire order"
    resource.entity.root.id = "root"
    resource.entity.root.body.SetInParent()
    for component_id in ("a", "B"):
        child = resource.entity.root.children.add()
        child.id = component_id
        child.body.SetInParent()
    for constraint_id in ("z", "A"):
        constraint = resource.entity.constraints.add()
        constraint.id = constraint_id

    kind, decoded = decode_inventory_resource(resource.SerializeToString(deterministic=True))
    assert kind == "entity"
    assert [child["id"] for child in decoded["root"]["children"]] == ["B", "a"]
    assert [constraint["id"] for constraint in decoded["constraints"]] == ["A", "z"]


def test_inventory_decoder_treats_root_and_world_as_ordinary_component_ids():
    resource = inventory_pb2.InventoryResource(schema_version=8)
    resource.entity.root.name = "Opaque component ids"
    resource.entity.root.id = "world"
    resource.entity.root.body.SetInParent()
    child = resource.entity.root.children.add()
    child.id = "root"
    child.body.SetInParent()

    kind, decoded = decode_inventory_resource(resource.SerializeToString(deterministic=True))
    assert kind == "entity"
    assert decoded["root"]["id"] == "world"
    assert decoded["root"]["children"][0]["id"] == "root"


def test_shared_inventory_schema_excludes_browser_backpack_state():
    assert not hasattr(inventory_pb2, "Backpack")
    assert not hasattr(inventory_pb2, "InventorySlot")
    voxel_fields = inventory_pb2.Voxel.DESCRIPTOR.fields_by_name
    for field in ("is_micro", "micro_x", "micro_y", "micro_z", "color_rgb", "material_id"):
        assert field in voxel_fields
    assert "micro_index" not in voxel_fields
    assert "color" not in voxel_fields


@pytest.mark.parametrize("material_id", [1, 2, 51, 61, 100, 101, 102, 151, 201, 202, 209, 212])
def test_inventory_voxel_material_round_trip_and_validation(material_id):
    canonical = {
        "type": "space-blockset",
        "version": 8,
        "name": "Emissive",
        "blocks": [{
            "dx": 0, "dy": 0, "dz": 0, "block": 1,
            "color": 0x22CCFF, "material_id": material_id,
        }],
    }
    encoded = encode_inventory_resource("blockset", canonical)
    assert decode_inventory_resource(encoded) == ("blockset", canonical)

    canonical["blocks"][0]["material_id"] = 213
    with pytest.raises(InventoryCodecError, match="material_id"):
        encode_inventory_resource("blockset", canonical)

    invalid_wire = inventory_pb2.InventoryResource(schema_version=8)
    invalid_wire.block_set.name = "Invalid"
    invalid_wire.block_set.blocks.add(color_rgb=1, material_id=213)
    with pytest.raises(InventoryCodecError, match="material_id"):
        decode_inventory_resource(invalid_wire.SerializeToString())


def test_inventory_v8_constraint_references_use_presence_instead_of_string_sentinels():
    assert inventory_pb2.DESCRIPTOR.package == "entropydrop.space.inventory.v8"
    fields = inventory_pb2.EntityConstraint.DESCRIPTOR.fields_by_name
    assert {name: field.number for name, field in fields.items()} == {
        "id": 1,
        "type": 2,
        "body_a_component_id": 3,
        "body_b_component_id": 4,
        "anchor_a": 5,
        "anchor_b": 6,
        "axis_a": 7,
        "axis_b": 8,
        "reference_a": 9,
        "reference_b": 10,
        "limits": 11,
        "stiffness": 12,
        "collide_connected": 13,
    }
    assert fields["body_a_component_id"].has_presence is True
    assert "body_a_is_world" not in fields


def test_inventory_codec_sorts_voxels_at_the_encoding_boundary():
    unsorted = {
        "type": "space-blockset",
        "version": 8,
        "name": "Order",
        "blocks": [
            {"dx": 1, "dy": 0, "dz": 0, "block": 1, "color": 2},
            {"dx": 0, "dy": 0, "dz": 0, "block": 1, "color": 1},
        ],
    }
    sorted_copy = {**unsorted, "blocks": list(reversed(unsorted["blocks"]))}
    assert encode_inventory_resource("blockset", unsorted) == encode_inventory_resource(
        "blockset",
        sorted_copy,
    )


def test_inventory_decoder_uses_standard_oneof_merge_and_invalid_wire_semantics():
    kind, color_set = decode_inventory_resource(bytes.fromhex(
        "080852030a0142080862080a01431203d6e848"
    ))
    assert kind == "colorset"
    assert color_set == {
        "type": "space-colorset",
        "version": 8,
        "name": "C",
        "entries": [],
    }

    kind, block_set = decode_inventory_resource(bytes.fromhex(
        "080852030a0142520412020801"
    ))
    assert kind == "blockset"
    assert block_set["name"] == "B"
    assert block_set["blocks"][0]["dx"] == -1

    with pytest.raises(InventoryCodecError, match="not valid Protobuf"):
        decode_inventory_resource(bytes.fromhex(f"{CROSS_LANGUAGE_BLOCKSET_HEX}00deadbeef"))
    with pytest.raises(InventoryCodecError, match="not valid Protobuf"):
        decode_inventory_resource(bytes.fromhex("080352070a01ff12020801"))

    with pytest.raises(InventoryCodecError, match="schema version"):
        decode_inventory_resource(bytes.fromhex("090352050a01781200"))
    kind, empty_block_set = decode_inventory_resource(bytes.fromhex("080852005001"))
    assert kind == "blockset"
    assert empty_block_set["blocks"] == []

    kind, bom_entity = decode_inventory_resource(bytes.fromhex(
        "08085a120a0178120d0a07efbbbf726f6f741a002200"
    ))
    assert kind == "entity"
    assert bom_entity["root"]["id"] == "\ufeffroot"


def test_recursive_entity_round_trip_keeps_component_local_body_script_and_seats():
    canonical = {
        "type": "space-entity",
        "version": 8,
        "root": {
            "name": "Rover",
            "id": "root",
            "anchorRotation": [0, 0, math.sqrt(0.5), math.sqrt(0.5)],
            "body": {"type": "dynamic", "useGravity": False},
            "blocks": [{"dx": 0, "dy": 0, "dz": 0, "block": 1, "color": 1}],
            "seats": [{"position": [0, 1, 0]}],
            "children": [{
                "id": "wheel",
                "name": "Wheel module",
                "pivot": [1, 0, 0],
                "localPosition": [1, 2, 3],
                "localRotation": [0, 1, 0, 0],
                "anchorRotation": [math.sqrt(0.5), 0, 0, math.sqrt(0.5)],
                "body": {"type": "kinematic", "collisionEnabled": False},
                "blocks": [{"dx": 1, "dy": 0, "dz": 0, "block": 1, "color": 2}],
                "script": "self.setLocalSpin([1,0,0], 60);",
                "scriptLanguage": "assemblyscript",
                "scriptDisabled": True,
                "seats": [],
                "children": [],
            }],
        },
        "constraints": [],
    }
    kind, decoded = decode_inventory_resource(encode_inventory_resource("entity", canonical))
    assert kind == "entity"
    assert decoded == canonical


def test_seat_rider_orientation_round_trips_and_identity_stays_implicit():
    canonical = {
        "type": "space-entity",
        "version": 8,
        "root": {
            "name": "Rover",
            "id": "root",
            "body": {"type": "dynamic"},
            "blocks": [{"dx": 0, "dy": 0, "dz": 0, "block": 1, "color": 1}],
            "seats": [
                {"position": [0, 1, 0]},
                {
                    "position": [0, 1, 1],
                    "rotation": [0, math.sqrt(0.5), 0, math.sqrt(0.5)],
                    "fixedOrientation": True,
                },
            ],
            "children": [],
        },
        "constraints": [],
    }
    encoded = encode_inventory_resource("entity", canonical)
    decoded = decode_inventory_resource(encoded)[1]
    assert decoded == canonical
    # Re-encoding canonical output is byte-stable, so the optional field only
    # appears when a seat actually carries an orientation or the lock flag.
    assert encode_inventory_resource("entity", decoded) == encoded

    # An explicit identity rotation is the documented implicit default and is
    # dropped, while the lock flag survives on its own.
    identity = {
        **canonical,
        "root": {
            **canonical["root"],
            "seats": [{"position": [0, 1, 0], "rotation": [0, 0, 0, 1], "fixedOrientation": True}],
        },
    }
    assert decode_inventory_resource(encode_inventory_resource("entity", identity))[1]["root"]["seats"] == [
        {"position": [0.0, 1.0, 0.0], "fixedOrientation": True}
    ]


def test_inventory_digest_includes_component_transforms():
    canonical = {
        "type": "space-entity",
        "version": 8,
        "root": {
            "name": "Arm",
            "id": "root",
            "body": {"type": "dynamic"},
            "blocks": [{"dx": 0, "dy": 0, "dz": 0, "block": 1, "color": 1}],
            "seats": [],
            "children": [{
                "id": "arm",
                "localPosition": [1, 0, 0],
                "localRotation": [0, 0, 0, 1],
                "anchorRotation": [0, 0, 0, 1],
                "body": {"type": "kinematic"},
                "blocks": [],
                "seats": [],
                "children": [],
            }],
        },
        "constraints": [],
    }
    moved = {
        **canonical,
        "root": {
            **canonical["root"],
            "children": [{**canonical["root"]["children"][0], "localPosition": [2, 0, 0]}],
        },
    }

    assert inventory_content_digest("entity", canonical) != inventory_content_digest("entity", moved)


def test_inventory_digest_ignores_display_name_but_not_content():
    first = {
        "type": "space-colorset",
        "version": 8,
        "name": "First",
        "entries": [
            {"stops": [{"color": "#123456", "position": 0.0}], "material_id": 0}
            for _ in range(9)
        ],
    }
    renamed = {**first, "name": "Renamed"}
    changed = {
        **first,
        "entries": [
            {"stops": [{"color": "#654321", "position": 0.0}], "material_id": 0}
            for _ in range(9)
        ],
    }
    assert inventory_content_digest("colorset", first) == inventory_content_digest("colorset", renamed)
    assert inventory_content_digest("colorset", first) != inventory_content_digest("colorset", changed)


def test_colorset_gradients_and_materials_round_trip_with_five_stop_limit():
    canonical = {
        "type": "space-colorset",
        "version": 8,
        "name": "Gradient",
        "entries": [{
            "stops": [
                {"color": "#000000", "position": 0.0},
                {"color": "#223344", "position": 0.2},
                {"color": "#556677", "position": 0.5},
                {"color": "#aabbcc", "position": 0.8},
                {"color": "#ffffff", "position": 1.0},
            ],
            "material_id": 1,
        }],
    }
    encoded = encode_inventory_resource("colorset", canonical)
    assert decode_inventory_resource(encoded) == ("colorset", canonical)

    too_many = deepcopy(canonical)
    too_many["entries"][0]["stops"].append({"color": "#123456", "position": 1.0})
    with pytest.raises(InventoryCodecError, match="between 1 and 5"):
        encode_inventory_resource("colorset", too_many)


def test_component_names_round_trip_at_every_depth_but_never_affect_content_digest():
    def component(component_id, name, children):
        return {"id": component_id, "name": name, "body": {"type": "dynamic"},
                "blocks": [], "seats": [], "children": children}

    entity = {"type": "space-entity", "version": 8, "constraints": [],
              "root": component("world", "Chassis", [component("root", "Module", [component("tip", "Tip", [])])])}
    encoded = encode_inventory_resource("entity", entity)
    assert encoded.hex() == "08085a3412320a05776f726c641a00421e0a04726f6f741a00420c0a037469701a00620354697062064d6f64756c65620743686173736973"
    assert inventory_content_digest("entity", entity).hex() == "e108348e263f37f66f8288beb95c9887a43943bfd07ae5b6cdb9fb481c197661"
    assert decode_inventory_resource(encoded)[1] == entity
    assert "name" not in inventory_pb2.Entity.DESCRIPTOR.fields_by_name
    renamed = deepcopy(entity)
    renamed["root"]["name"] = "Renamed"
    renamed["root"]["children"][0]["name"] = "Renamed"
    renamed["root"]["children"][0]["children"][0]["name"] = ""
    assert encode_inventory_resource("entity", renamed) != encoded
    assert inventory_content_digest("entity", renamed) == inventory_content_digest("entity", entity)
    renamed["root"]["children"][0]["children"][0]["id"] = "different"
    assert inventory_content_digest("entity", renamed) != inventory_content_digest("entity", entity)


def test_inventory_decoder_rejects_non_v8_and_missing_content_messages():
    with pytest.raises(InventoryCodecError, match="schema version 8"):
        decode_inventory_resource(b"\x08\x04")
    with pytest.raises(InventoryCodecError, match="root.name"):
        encode_inventory_resource("entity", {"name": "obsolete", "root": {}})
    with pytest.raises(InventoryCodecError, match="does not contain"):
        decode_inventory_resource(b"\x08\x08")


def test_inventory_decoder_rejects_missing_recursive_entity_messages():
    resource = inventory_pb2.InventoryResource(schema_version=8)
    resource.entity.SetInParent()
    with pytest.raises(InventoryCodecError, match="missing its root component"):
        decode_inventory_resource(resource.SerializeToString())

    resource.entity.root.id = "root"
    with pytest.raises(InventoryCodecError, match="missing its body configuration"):
        decode_inventory_resource(resource.SerializeToString())

    resource.entity.root.body.SetInParent()
    resource.entity.root.seats.add()
    with pytest.raises(InventoryCodecError, match="seat without a position"):
        decode_inventory_resource(resource.SerializeToString())


def test_inventory_codec_canonicalizes_signed_zero_for_every_double_field():
    negative_zero = {
        "type": "space-entity",
        "version": 8,
        "root": {
            "name": "Signed zero",
            "id": "root",
            "pivot": [-0.0, -0.0, -0.0],
            "anchorRotation": [-0.0, -0.0, -0.0, 1.0],
            "body": {
                "type": "dynamic",
                "mass": -0.0,
                "restitution": -0.0,
                "friction": -0.0,
            },
            "blocks": [{"dx": 0, "dy": 0, "dz": 0, "block": 1, "color": 1}],
            "seats": [{"position": [-0.0, -0.0, -0.0]}],
            "children": [{
                "id": "child",
                "pivot": [-0.0, -0.0, -0.0],
                "localPosition": [-0.0, -0.0, -0.0],
                "localRotation": [-0.0, -0.0, -0.0, 1.0],
                "anchorRotation": [-0.0, -0.0, -0.0, 1.0],
                "body": {"type": "kinematic"},
                "blocks": [],
                "seats": [],
                "children": [],
            }],
        },
        "constraints": [{
            "id": "joint",
            "type": "point",
            "bodyA": "root",
            "bodyB": "child",
            "anchorA": [-0.0, -0.0, -0.0],
            "anchorB": [-0.0, -0.0, -0.0],
            "axisA": [-0.0, -0.0, -0.0],
            "axisB": [-0.0, -0.0, -0.0],
            "referenceA": [-0.0, -0.0, -0.0],
            "referenceB": [-0.0, -0.0, -0.0],
            "limits": {"min": -0.0, "max": -0.0},
            "stiffness": -0.0,
        }],
    }

    def positive_zero(value):
        if isinstance(value, float):
            return 0.0 if value == 0.0 else value
        if isinstance(value, list):
            return [positive_zero(item) for item in value]
        if isinstance(value, dict):
            return {key: positive_zero(item) for key, item in value.items()}
        return value

    encoded = encode_inventory_resource("entity", negative_zero)
    assert encoded == encode_inventory_resource("entity", positive_zero(negative_zero))

    _kind, decoded = decode_inventory_resource(encoded)

    def assert_no_negative_zero(value):
        if isinstance(value, float) and value == 0.0:
            assert math.copysign(1.0, value) == 1.0
        elif isinstance(value, list):
            for item in value:
                assert_no_negative_zero(item)
        elif isinstance(value, dict):
            for item in value.values():
                assert_no_negative_zero(item)

    assert_no_negative_zero(decoded)


def test_inventory_v8_preserves_all_512_micro_offsets():
    blocks = [{"dx": -1, "dy": 255, "dz": 0, "block": 1,
               "mx": x, "my": y, "mz": z, "color": x + 8*y + 64*z}
              for x in range(8) for y in range(8) for z in range(8)]
    encoded = encode_inventory_resource("blockset", {
        "type": "space-blockset", "version": 8, "name": "Grid", "blocks": blocks})
    kind, decoded = decode_inventory_resource(encoded)
    assert kind == "blockset"
    assert len(decoded["blocks"]) == 512
    assert len({(b["mx"], b["my"], b["mz"]) for b in decoded["blocks"]}) == 512
    wire = inventory_pb2.InventoryResource.FromString(encoded)
    assert all(b.is_micro for b in wire.block_set.blocks)
    assert max(b.micro_x for b in wire.block_set.blocks) == 7
    assert max(b.micro_y for b in wire.block_set.blocks) == 7
    assert max(b.micro_z for b in wire.block_set.blocks) == 7
    assert max(b.color_rgb for b in wire.block_set.blocks) == 511


def test_legacy_v6_definitions_convert_to_canonical_v8():
    for legacy, expected in (
        (LEGACY_V6_BLOCKSET_HEX, CROSS_LANGUAGE_BLOCKSET_HEX),
        (LEGACY_V6_CANONICAL_ENTITY_HEX, CROSS_LANGUAGE_CANONICAL_ENTITY_HEX),
    ):
        kind, portable, canonical, digest = convert_v6_inventory_resource(bytes.fromhex(legacy))
        assert canonical.hex() == expected
        assert portable["version"] == 8
        assert digest == inventory_content_digest(kind, portable)

    legacy_colorset = inventory_v6_pb2.InventoryResource(schema_version=6)
    legacy_colorset.color_set.name = "Old"
    legacy_colorset.color_set.colors.append(0x123456)
    kind, portable, canonical, digest = convert_v6_inventory_resource(
        legacy_colorset.SerializeToString(deterministic=True)
    )
    assert kind == "colorset"
    assert portable["entries"] == [{
        "stops": [{"color": "#123456", "position": 0.0}],
        "material_id": 0,
    }]
    assert decode_inventory_resource(canonical) == ("colorset", portable)


def test_legacy_v6_conversion_rejects_other_schema_versions():
    resource = inventory_v6_pb2.InventoryResource(schema_version=5)
    with pytest.raises(InventoryCodecError, match="expected legacy schema version 6"):
        convert_v6_inventory_resource(resource.SerializeToString(deterministic=True))


def test_legacy_v7_colorsets_upgrade_to_v8_gradient_entries():
    legacy = inventory_pb2.InventoryResource(schema_version=7)
    legacy.color_set.name = "Legacy palette"
    legacy.color_set.legacy_colors.extend([0x123456, 0xABCDEF])

    kind, portable, canonical, digest = convert_v7_inventory_resource(
        legacy.SerializeToString(deterministic=True)
    )

    assert kind == "colorset"
    assert portable == {
        "type": "space-colorset",
        "version": 8,
        "name": "Legacy palette",
        "entries": [
            {"stops": [{"color": "#123456", "position": 0.0}], "material_id": 0},
            {"stops": [{"color": "#abcdef", "position": 0.0}], "material_id": 0},
        ],
    }
    assert decode_inventory_resource(canonical) == (kind, portable)
    assert digest == inventory_content_digest(kind, portable)


def test_legacy_scripts_clear_recursively_and_assemblyscript_round_trips():
    resource = inventory_pb2.InventoryResource(schema_version=8)
    resource.entity.root.id = "root"
    resource.entity.root.script = "self.state.old = true;"
    resource.entity.root.body.SetInParent()
    child = resource.entity.root.children.add(id="arm")
    child.script = "throw new Error('old');"
    child.body.SetInParent()
    _, portable = decode_inventory_resource(resource.SerializeToString())
    assert portable["root"]["script"] == ""
    assert portable["root"]["children"][0]["script"] == ""
    assert portable["root"]["scriptLanguage"] == "assemblyscript"
    portable["root"]["script"] = 'self.state.setNumber("n", 1);'
    _, restored = decode_inventory_resource(encode_inventory_resource("entity", portable))
    assert restored["root"]["script"] == portable["root"]["script"]
    del portable["root"]["scriptLanguage"]
    _, cleared = decode_inventory_resource(encode_inventory_resource("entity", portable))
    assert cleared["root"]["script"] == ""
