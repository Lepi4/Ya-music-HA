## Ya-music-HAOS 0.4.8 - HEOS transport and status recovery

- HEOS pause and toggle now target the current group leader. Toggle reads fresh transport state, and receiver faults are reported instead of being treated as success.
- The status panel remains available when a Station source list is missing during startup or the Station entity is temporarily absent while a direct output is restored.
- Status diagnostics no longer log exception text or return it to the panel, avoiding accidental exposure of stream URLs or secrets.\n