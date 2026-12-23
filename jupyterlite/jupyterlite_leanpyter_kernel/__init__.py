"""The leanpyter kernel for JupyterLite.

The package holds a prebuilt labextension and a site addon.
"""

__version__ = "0.1.0"


def _jupyter_labextension_paths() -> list[dict[str, str]]:
    return [{"src": "labextension", "dest": "@leanpyter/jupyterlite-kernel"}]
