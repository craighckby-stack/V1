"""
Package initialization for scripts directory.

This module makes the scripts directory a proper Python package,
enabling relative imports in test files and other modules.
"""

__version__ = "1.0.0"
__author__ = "Project Team"
__email__ = "[REDACTED_PII]"
__description__ = "Scripts package for project utilities"

# Package constants
PACKAGE_NAME = "scripts"
VERSION = __version__
AUTHOR = __author__
EMAIL = __email__
DESCRIPTION = __description__

# Type annotations for package metadata
from typing import Optional

def get_package_info() -> dict:
    """Return package metadata as a dictionary."""
    return {
        "name": PACKAGE_NAME,
        "version": VERSION,
        "author": AUTHOR,
        "email": EMAIL,
        "description": DESCRIPTION
    }

def get_version() -> str:
    """Return the package version."""
    return VERSION

def get_author() -> str:
    """Return the package author."""
    return AUTHOR

def get_description() -> str:
    """Return the package description."""
    return DESCRIPTION