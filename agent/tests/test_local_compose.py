"""``docker-compose.yml``: where the local services publish their ports.

``mise //agent:local:up`` starts DynamoDB Local from this file. The tools on the
developer's machine call it on ``localhost:8000`` and the agent container reaches
it over the Docker network, so every port is published on the loopback interface
only. The file is read as YAML; Docker is not called.
"""

from pathlib import Path

import yaml

_COMPOSE = Path(__file__).resolve().parents[1] / "docker-compose.yml"


def test_local_services_publish_their_ports_on_the_loopback_interface_only():
    services = yaml.safe_load(_COMPOSE.read_text(encoding="utf-8"))["services"]
    published = [
        (name, port) for name, service in services.items() for port in service.get("ports", [])
    ]

    assert published, f"found no published port in {_COMPOSE}: nothing was checked"
    elsewhere = [(name, port) for name, port in published if not str(port).startswith("127.0.0.1:")]
    assert not elsewhere, (
        f'{_COMPOSE.name}: every entry of "ports" has to start with "127.0.0.1:", '
        f"the loopback interface of the developer's machine; these do not: {elsewhere}"
    )
