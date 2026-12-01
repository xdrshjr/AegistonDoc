"""Bridge the Sidecar's byte streams to the shared local storage lock and format."""

import asyncio
import sys
from pathlib import Path

from shared_py.storage import (
    InvalidObjectKeyError,
    LocalObjectStorage,
    ObjectNotFoundError,
)


async def main() -> None:
    method, root, key = sys.argv[1:]
    # The constructor requires a signing key. This process only does direct I/O.
    storage = LocalObjectStorage(Path(root), "docx-sidecar-local-storage")
    if method == "get":
        sys.stdout.buffer.write(await storage.get_bytes(key))
    elif method == "put":
        metadata = await storage.put_bytes(
            key,
            sys.stdin.buffer.read(),
            content_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        )
        sys.stdout.write(metadata.model_dump_json())
    else:
        raise ValueError("Invalid local storage method")


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except InvalidObjectKeyError:
        sys.exit(2)
    except ObjectNotFoundError:
        sys.exit(3)
