"""Decouple preemptible physics leases from exclusive code execution leases."""
from alembic import op
import sqlalchemy as sa

revision = "space_0014"
down_revision = "space_0013"
branch_labels = None
depends_on = None


def upgrade():
    with op.batch_alter_table("space_world_entities") as batch:
        batch.add_column(
            sa.Column("authored_revision", sa.BigInteger(), nullable=False, server_default="1")
        )
        batch.add_column(
            sa.Column("execution_lease_kind", sa.String(16), nullable=False, server_default="none")
        )
        batch.create_check_constraint(
            "ck_space_world_entity_authored_revision",
            "authored_revision >= 1",
        )
        batch.create_check_constraint(
            "ck_space_world_entity_lease_kind",
            "execution_lease_kind IN ('none', 'physics', 'code')",
        )
    op.execute(sa.text("UPDATE space_world_entities SET authored_revision = revision"))
    op.execute(sa.text(
        "UPDATE space_world_entities SET execution_lease_kind = 'code' "
        "WHERE execution_mode = 'browser' AND desired_run_state = 'running' "
        "AND execution_instance_id IS NOT NULL"
    ))


def downgrade():
    op.execute(sa.text(
        "UPDATE space_world_entities SET execution_instance_id = NULL, "
        "execution_user_id = NULL, execution_lease_expires_at = NULL, "
        "execution_epoch = execution_epoch + 1 "
        "WHERE execution_lease_kind = 'physics'"
    ))
    with op.batch_alter_table("space_world_entities") as batch:
        batch.drop_constraint("ck_space_world_entity_lease_kind", type_="check")
        batch.drop_constraint("ck_space_world_entity_authored_revision", type_="check")
        batch.drop_column("execution_lease_kind")
        batch.drop_column("authored_revision")
