# Yandex Music Chaos 0.4.9

- HEOS Play and Pause use Home Assistant's native media player services on the current group leader.
- AVTransport SOAP is used only to read transport state, track URI, and progress.
- Toggle checks fresh transport state and URI before acting. It preserves the selected queue item and only restores route monitoring when the observed URI belongs to that route.
- Existing Station source-list startup handling and secret-safe status diagnostics are retained.
