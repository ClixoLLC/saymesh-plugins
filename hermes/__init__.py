"""saymesh-plugin for Hermes Agent. See README.md and plugin.py."""

from .plugin import SayMeshPlugin


def register(ctx):
    """Hermes calls this once when the plugin loads."""
    SayMeshPlugin(ctx).register()
