"""Run the integrated Space development stack entirely on this computer."""
import argparse
import fcntl
import json
import os
from pathlib import Path
import secrets
import signal
import socket
import subprocess
import sys
import tempfile
import time
from urllib.request import ProxyHandler, build_opener

ROOT = Path(__file__).resolve().parents[1]
SERVER = ROOT / "server"
ACCOUNTS = ROOT.parent / "entropydrop_backend"
FRONTEND = ROOT.parent / "entropydrop_frontend"
STATE = ROOT / ".local" / "space-local"
SECRETS = STATE / ".env.secrets"
MODE_FILE = STATE / "mode"
WEB_PORT = 5173
WEB = f"http://localhost:{WEB_PORT}"
GATEWAY = "http://localhost:18084"
GATEWAY_INTERNAL = "http://127.0.0.1:18084"
SPACE = "http://127.0.0.1:18085"
ENTRY = WEB + "/space/app/"
SPACE_PYTHON = Path(os.environ.get("SPACE_PYTHON", SERVER / ".venv/bin/python")).absolute()
ACCOUNT_PYTHON = ACCOUNTS / ".venv/bin/python"
if not ACCOUNT_PYTHON.is_file():
    ACCOUNT_PYTHON = ACCOUNTS / "venv/bin/python"
HTTP = build_opener(ProxyHandler({}))
COMPOSE = ["docker", "compose", "-p", "entropydrop-space-local", "--env-file", str(SECRETS),
           "-f", str(ROOT / "compose.local.yaml")]


def process_env():
    # Keep application configuration and cloud credentials out of this profile.
    return {k: os.environ[k] for k in ("PATH", "HOME", "USER", "TMPDIR", "LANG", "LC_ALL",
                                       "SYSTEMROOT") if k in os.environ}


def load_secrets(create=False):
    if create and not SECRETS.exists():
        keys = ["LOCAL_WORLD_PASSWORD", "LOCAL_ACCOUNT_PASSWORD", "LOCAL_RPC_TOKEN",
                "LOCAL_JOIN_SECRET", "LOCAL_JWT_SECRET"]
        with tempfile.NamedTemporaryFile(mode="w", dir=STATE, prefix=".env.", delete=False) as out:
            for key in keys:
                print(f"{key}={secrets.token_urlsafe(48)}", file=out)
        os.replace(out.name, SECRETS)
    return dict(line.split("=", 1) for line in SECRETS.read_text().splitlines())


def read_saved_mode() -> bool:
    """Return True if the currently running stack was started with --isolated."""
    try:
        return MODE_FILE.read_text(encoding="utf-8").strip() == "isolated"
    except FileNotFoundError:
        return False


def service_envs(values, *, isolated: bool = False):
    common = {
        **process_env(),
        "ENV_FILE": os.devnull,
        "ENVIRONMENT": "local",
        "CORS_ORIGINS": f"{WEB},http://127.0.0.1:{WEB_PORT}",
        "SPACE_ACCOUNT_SERVICE_TOKEN": values["LOCAL_RPC_TOKEN"],
        "SPACE_PUBLIC_API_URL": GATEWAY,
        "AWS_EC2_METADATA_DISABLED": "true",
        "PYTHONDONTWRITEBYTECODE": "1",
        "PYTHONPATH": str(ROOT / "tools"),
    }
    if isolated:
        account = {
            **common,
            "DATABASE_URL": f"postgresql://accounts_local:{values['LOCAL_ACCOUNT_PASSWORD']}@127.0.0.1:18436/accounts_local",
            "REDIS_URL": "redis://127.0.0.1:18384/1",
            "JWT_SECRET_KEY": values["LOCAL_JWT_SECRET"],
            "JWT_ALGORITHM": "HS256",
            "AUTH_SESSION_COOKIE_NAME": "ed_space_local",
            "SPACE_SERVICE_URL": SPACE,
            "SPACE_AGENT_VERIFICATION_URI": WEB + "/space/authorize",
        }
    else:
        env_path = ACCOUNTS / ".env"
        if not env_path.is_file():
            raise RuntimeError(
                f"Missing {env_path} for unified main-site + Space mode. "
                "Create entropydrop_backend/.env or start with --isolated."
            )
        account = {
            **common,
            "ENV_FILE": str(env_path),
            "ENVIRONMENT": "development",
            "STRICT_CONFIG_VALIDATION": "false",
            "AUTH_SESSION_COOKIE_SECURE": "false",
            "AUTH_SESSION_COOKIE_DOMAIN": "",
            "SPACE_STANDALONE": "false",
            "SPACE_SERVICE_URL": SPACE,
            "SPACE_AGENT_VERIFICATION_URI": WEB + "/space/authorize",
        }
    space = {
        **common,
        "DATABASE_URL": f"postgresql://space_local:{values['LOCAL_WORLD_PASSWORD']}@127.0.0.1:18435/space_local",
        "REDIS_URL": "redis://127.0.0.1:18384/0",
        "SPACE_ACCOUNT_API_URL": GATEWAY_INTERNAL,
        "SPACE_ACCOUNT_PUBLIC_API_URL": GATEWAY,
        "SPACE_WS_ALLOWED_ORIGINS": f"{WEB},http://127.0.0.1:{WEB_PORT}",
        "SPACE_JOIN_TICKET_SECRET": values["LOCAL_JOIN_SECRET"],
        "SPACE_HOSTING_ENABLED": "true",
        "SPACE_OBJECT_DIR": str(STATE / "objects"),
    }
    if "SPACE_HOSTING_CORE_LIMIT" in os.environ:
        space["SPACE_HOSTING_CORE_LIMIT"] = os.environ["SPACE_HOSTING_CORE_LIMIT"]
    return account, space


def bootstrap_worlds():
    from routers.space import _get_or_create_bootstrap_world
    from space.database import SessionLocal
    from space.worlds import configured_worlds

    with SessionLocal() as db:
        for world in configured_worlds():
            _get_or_create_bootstrap_world(db, world.slug)


def hosting_capacity():
    from sqlalchemy import func
    from space.database import SessionLocal
    from space.models import SpaceHostingWorker
    from space.worlds import configured_worlds

    worlds = {world.id for world in configured_worlds()}
    with SessionLocal() as db:
        leases = db.query(SpaceHostingWorker).filter(SpaceHostingWorker.world_id.in_(worlds),
            SpaceHostingWorker.lease_expires_at > func.now()).all()
        if len(leases) != len(worlds):
            return 0
        return min(len(lease.core_cpu_ids) for lease in leases)


def ready(space):
    for path in ("/ready", "/space/ready"):
        with HTTP.open(GATEWAY_INTERNAL + path, timeout=3) as response:
            if json.load(response).get("status") != "ready":
                raise RuntimeError(f"{path} is not ready")
    with HTTP.open(ENTRY, timeout=3) as response:
        if b"space-entry-gate" not in response.read():
            raise RuntimeError("Space client is not mounted")
    slots = int(subprocess.check_output([SPACE_PYTHON, "-c", "from local_dev import hosting_capacity; print(hosting_capacity())"],
                                        cwd=SERVER, env=space, text=True))
    if not slots:
        raise RuntimeError("Waiting for the hosting worker to register the development worlds")
    return slots


def stop_children(children):
    for proc in reversed(children):
        if proc.poll() is None:
            try:
                os.killpg(proc.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
    for proc in children:
        try:
            proc.wait(timeout=8)
        except subprocess.TimeoutExpired:
            os.killpg(proc.pid, signal.SIGKILL)
            proc.wait()


def start(*, isolated: bool = False):
    with (STATE / "run.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise RuntimeError("Local development is already running") from None
        (STATE / "stop").unlink(missing_ok=True)
        account, space = service_envs(load_secrets(create=True), isolated=isolated)
        env = process_env()
        for path in (ACCOUNT_PYTHON, SPACE_PYTHON, FRONTEND / "node_modules/.bin/vite", ROOT / "node_modules/.bin/esbuild"):
            if not path.exists():
                raise RuntimeError(f"Missing {path}. Install the local prerequisites in README.md.")
        if not isolated:
            # Guard against ever pointing local unified dev at a remote/production database.
            subprocess.run(
                [ACCOUNT_PYTHON, "-c",
                 "from config import settings; from dev_space_accounts import require_development_database; "
                 "require_development_database(settings)"],
                cwd=ACCOUNTS, env=account, check=True,
            )
        # Import only the public OAuth audience from the account checkout.
        google_client_id = os.environ.get("GOOGLE_CLIENT_ID")
        if google_client_id is None:
            google_client_id = subprocess.check_output(
                [ACCOUNT_PYTHON, "-c", "from dotenv import dotenv_values; "
                 "print(dotenv_values('.env', interpolate=False).get('GOOGLE_CLIENT_ID') or '')"],
                cwd=ACCOUNTS, env=env, text=True,
            ).strip()
        if isolated or google_client_id.strip():
            account["GOOGLE_CLIENT_ID"] = google_client_id.strip()
        MODE_FILE.write_text("isolated\n" if isolated else "unified\n", encoding="utf-8")
        for port in (WEB_PORT, 18084, 18085):
            with socket.socket() as check:
                check.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                check.bind(("127.0.0.1", port))
        host = subprocess.check_output(["docker", "context", "inspect", "--format",
                                        "{{.Endpoints.docker.Host}}"], env=env, text=True).strip()
        if not host.startswith("unix://"):
            raise RuntimeError("Select a local Docker context for this profile")
        subprocess.run(["npm", "run", "build:server-runtime"], cwd=ROOT, env=env, check=True)
        children = []
        compose_services = [] if isolated else ["worlds", "redis"]
        try:
            subprocess.run([*COMPOSE, "up", "-d", "--wait", "--wait-timeout", "90", *compose_services], env=env, check=True)
            subprocess.run([ACCOUNT_PYTHON, "-m", "alembic", "upgrade", "head"], cwd=ACCOUNTS, env=account, check=True)
            subprocess.run([SPACE_PYTHON, "-m", "alembic", "-c", "space/alembic.ini", "upgrade", "head"],
                           cwd=SERVER, env=space, check=True)
            subprocess.run([SPACE_PYTHON, "-c", "from local_dev import bootstrap_worlds; bootstrap_worlds()"],
                           cwd=SERVER, env=space, check=True)
            vite_env = {**env, "VITE_API_BASE_URL": GATEWAY, "VITE_SPACE_API_BASE_URL": GATEWAY,
                        "VITE_MAIN_SITE_ORIGIN": WEB, "VITE_SPACE_URL": ENTRY,
                        "VITE_GOOGLE_CLIENT_ID": google_client_id.strip(),
                        "VITE_UMAMI_WEBSITE_ID": "", "VITE_UMAMI_SCRIPT_URL": ""}
            uvicorn = ["-m", "uvicorn", "--host", "127.0.0.1", "--no-access-log", "--port"]
            for command, cwd, child_env in (
                ([ACCOUNT_PYTHON, *uvicorn, "18084", "main:app"], ACCOUNTS, account),
                ([SPACE_PYTHON, *uvicorn, "18085", "space.main:app"], SERVER, space),
                ([SPACE_PYTHON, "-m", "space.hosting_worker"], SERVER, space),
                (["node", "--input-type=module", "-e", """
                    import { createServer } from 'vite';
                    const web = new URL(process.env.VITE_MAIN_SITE_ORIGIN);
                    const server = await createServer({
                        cacheDir: process.argv[1],
                        plugins: [{
                            name: 'local-space-origin',
                            enforce: 'pre',
                            configureServer(vite) {
                                vite.middlewares.use((req, res, next) => {
                                    // Redirect 127.0.0.1 bookmarks to localhost so Google OAuth JS origins and cookies match.
                                    if (req.headers.host !== '127.0.0.1:' + web.port || !req.url?.startsWith('/')) return next();
                                    res.writeHead(307, { Location: web.origin + req.url });
                                    res.end();
                                });
                            },
                        }],
                        // The integrated frontend mounts Space through middleware,
                        // so its HTML scan alone misses the Space dependency graph.
                        optimizeDeps: { entries: ['index.html', process.argv[2]] },
                        server: { host: '127.0.0.1', port: Number(web.port), strictPort: true },
                    });
                    await server.listen();
                """, str(ROOT / "node_modules/.vite-space-local"), str(ROOT / "client/src/entry.ts")], FRONTEND, vite_env),
            ):
                children.append(subprocess.Popen(command, cwd=cwd, env=child_env, start_new_session=True))
            deadline = time.monotonic() + 60
            started = False
            while not (STATE / "stop").exists():
                for proc in children:
                    if proc.poll() is not None:
                        raise RuntimeError(f"Local service exited ({proc.returncode}): {proc.args[:3]}")
                if not started:
                    try:
                        slots = ready(space)
                    except (OSError, ValueError, RuntimeError):
                        if time.monotonic() >= deadline:
                            raise RuntimeError("Timed out waiting for local development services") from None
                    else:
                        mode_label = "isolated accounts" if isolated else "unified main-site + Space"
                        print(f"Local dev ready ({mode_label}): {WEB} & {ENTRY} ({slots} hosting slots)\n"
                              "Open a test player: npm run dev:local -- play", flush=True)
                        started = True
                time.sleep(0.5)
        finally:
            stop_children(children)
            subprocess.run([*COMPOSE, "stop"], env=env, check=True)


def stop():
    with (STATE / "run.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            (STATE / "stop").touch()
            fcntl.flock(lock, fcntl.LOCK_EX)
        print("Local development stopped")


def write_player_state(number, output):
    from dev_space_accounts import (find_players, player_email, player_storage_state,
                                    provision_players, require_development_database, save_storage_state)
    import auth
    from backend_utils import award_daily_login_credits
    from config import settings
    from database import SessionLocal
    from models import User

    require_development_database(settings)
    with SessionLocal() as db:
        provision_players(db, User)
        player = find_players(db, User, [number])[player_email(number)]
        award_daily_login_credits(db, player)
        save_storage_state(Path(output), player_storage_state(db, player, auth, settings, WEB, GATEWAY))


def open_player(player, entry):
    isolated = read_saved_mode()
    account, space = service_envs(load_secrets(), isolated=isolated)
    ready(space)
    # Browser profiles contain session cookies and IndexedDB saves. Keep them
    # outside the workspace served by Vite and separate for each test player.
    profiles = Path.home() / ".local/share/entropydrop-space-local/players"
    profile = profiles / str(player)
    profile.mkdir(parents=True, mode=0o700, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="space-local-player-") as directory:
        state = Path(directory) / "player.json"
        subprocess.run([ACCOUNT_PYTHON, "-c", "import sys; from local_dev import write_player_state; "
                        "write_player_state(int(sys.argv[1]), sys.argv[2])", str(player), str(state)],
                       cwd=ACCOUNTS, env=account, check=True)
        subprocess.run(["node", ROOT / "tools/open-local-player.mjs", profile, state, entry], check=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", nargs="?", default="start", choices=["start", "status", "stop", "play", "login"])
    parser.add_argument("--player", type=int, default=1, metavar="1..100")
    parser.add_argument(
        "--isolated",
        action="store_true",
        help="Use Space's isolated local accounts PostgreSQL/Redis instead of entropydrop_backend/.env",
    )
    args = parser.parse_args()
    if not 1 <= args.player <= 100:
        parser.error("Choose a test player between 1 and 100")
    STATE.mkdir(parents=True, exist_ok=True, mode=0o700)
    if args.action == "start":
        signal.signal(signal.SIGTERM, signal.default_int_handler)
        start(isolated=args.isolated)
    elif args.action in ("play", "login"):
        open_player(args.player, ENTRY if args.action == "play" else WEB + "/")
    elif args.action == "status":
        isolated = read_saved_mode()
        _, space = service_envs(load_secrets(), isolated=isolated)
        slots = ready(space)
        mode_label = "isolated" if isolated else "unified"
        print(f"Local dev ready ({mode_label}): {WEB} & {ENTRY} ({slots} hosting slots)")
    else:
        stop()


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        pass
    except (OSError, RuntimeError, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
