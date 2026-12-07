# dsh-rea-curated

Curated REA MCP bridge for the DeepSeek Farm Android reverse-engineering profile. It starts one
REA process, filters the advertised tools to an explicit 19-tool surface and forwards cancellation.

## Tools

APK/JADX inspection, class and method references, resources, ADB devices/packages/logcat/screen,
native image and instruction inspection, call-target resolution, binary overview and evidence
bundles. `rea_inspect_capabilities` reports the live curated set and the ADB probe.

## Configuration

```yaml
- insert:
    - id: rea-curated
      name: dsh-rea-curated
```

Optional config:

- `tools`: explicit subset of `CURATED_TOOLS`.
- `requestTimeoutMs`: MCP request timeout.

Environment:

- `REA_COMMAND`: `rea` executable (default `~/.local/bin/rea`).
- `REA_JADX_MCP_JAR`: JADX MCP jar.
- `REA_ADB_PATH`: adb executable.

When the bridge cannot start, the plugin logs a warning and still exposes
`rea_inspect_capabilities`, so an unavailable capability is reported rather than assumed.

## Test

```sh
npm install --ignore-scripts
npm test
```

The suite starts the real REA 6.8 process and inspects the live curated set.
