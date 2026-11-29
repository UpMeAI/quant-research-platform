"""Deploy-time pins. Ops replaces every placeholder in its reviewed deploy commit."""

from .errors import MtlError


FROZEN_REV = 102
FROZEN_JSON_SHA256 = '3a132b09fa4571e1a69e3e6a932311cc1e2ab434c255a342f5ee1f541db911b1'
FROZEN_MD_SHA256 = '7743ca3d5731591f2391e14692f8283492cf53785af42be96c42ea3151937aab'
JOIN_MAP_SHA256 = '5b5f38b54999737bce650f02ece8935a4a24498da0b793d4c5c234a66e949fb7'
TSTART_REGISTRY_SHA256 = '6deeae3ff3f6bcb57595b7095563a0d1c47982496ceceeaff569a594c2228ad2'


def require_set():
    values = (
        FROZEN_REV,
        FROZEN_JSON_SHA256,
        FROZEN_MD_SHA256,
        JOIN_MAP_SHA256,
        TSTART_REGISTRY_SHA256,
    )
    if any(value == "PINS_NOT_SET" for value in values):
        raise MtlError("PINS_NOT_SET", 3)
    return values
