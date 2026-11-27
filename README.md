# Blender for DeepSeek Harness

A DeepSeek Harness bundle that adds Blender capability to every agent session:

- **`blender_inspect`** summarizes a `.blend` file: scene and render settings, frame range, objects with transforms, materials, mesh statistics, collections, data blocks.
- **`blender_run`** executes Python inside Blender in background mode: modeling, modifiers, geometry nodes, animation, import, and export (glTF/FBX/OBJ/STL).
- **`blender_render`** renders one frame to a PNG/JPEG/WebP and returns its path for `read_image`.
- **`blender_views`** renders orthographic front/right/back/top QC views and returns the scene bounds, so silhouette and proportions can be checked before a beauty render.
- **`blender`** runtime skill with the headless workflow, bpy recipes, and Blender 5.x engine notes; the agent loads it on demand.

## Inspired by

The tool surface and workflow draw on public Blender agent projects:

- [sixtysevenlf/dsh-blender-plugin](https://github.com/sixtysevenlf/dsh-blender-plugin) — DSH × Blender with a GUI bridge, a compact tool surface, an ops catalog, and a modeling skill built around evidence and QC.
- [blender-skills](https://github.com/ble/blender-skills) — 28 agent skills covering the Blender 5.x pipeline.
- [ahujasid/blender-mcp](https://github.com/ahujasid/blender-mcp) — the reference Blender MCP server.

The most useful lesson from those projects: a scripted agent should not freehand human faces or figures; it should measure, use base meshes and assets, and verify with orthographic views and numbers.

## Install

Install this directory as a bundle (Plugins → Add plugin, or the `plugin_manager` tool with `install_bundle` and this absolute path). The patch inserts one row, `tool-blender`.

## Configuration

The row accepts:

| Key | Default | Meaning |
|---|---|---|
| `blenderPath` | auto-detect | Blender executable; overrides `BLENDER_PATH` and platform defaults. |
| `timeoutMs` | `300000` | Default per-call timeout; each call can override it. |
| `maxOutputBytes` | `32768` | Bound on returned stdout/stderr text. |
| `factoryStartup` | `true` | Start from factory settings instead of user preferences and addons. |

Blender is discovered from `blenderPath`, then `BLENDER_PATH`, then `/opt/homebrew/bin/blender`, `/usr/local/bin/blender`, `/usr/bin/blender`, `/Applications/Blender*.app`, and Windows `Program Files/Blender Foundation/*`.

## How it works

Each tool call starts one `blender --background` process, writes a temporary script or job file, runs it with `--python-exit-code 1`, captures bounded stdout/stderr, then deletes the temporary directory. Nothing opens on screen, and state does not persist between calls: save a `.blend` or rebuild the scene each time.

Rendered images default to `<session working directory>/renders/blender-<timestamp>.png`; relative paths resolve against the session working directory.

## Install from the plugin market

This repository also serves a DSH plugin market index at
`https://raw.githubusercontent.com/sweetpoints/dsh-blender-plugin/main/market.json`.

Add that URL as a source in the Plugins **Discover** tab, then install **Blender** from the index. The index pins an exact commit of this repository, so installations are reproducible.

## Install from Git directly

```
plugin_manager install_bundle target: git+https://github.com/sweetpoints/dsh-blender-plugin.git#<commit>
```

Use the commit named by `market.json`; a branch name also works when installing interactively.

## Release a new version

1. Change the code and bump `version` in `package.json`.
2. Commit and push.
3. Append a `versions` entry to `market.json` with the new version, its commit SHA, and a `publishTimestamp`; keep older entries.
4. Install or update from the market.

The index lists immutable commits, so an existing version keeps installing the code it was published with.

## Requirements and limits

- Blender 4.x or 5.x installed locally. Verified on Blender 5.3 on macOS.
- Scripts run with the host user's permissions and are not sandboxed; review model-written code before running it on sensitive machines.
- Background mode has no 3D viewport, so viewport-only operators fail; use the data API.
- Engine ids differ across versions (`BLENDER_EEVEE` in 5.x, `BLENDER_EEVEE_NEXT` in 4.2–4.x). `blender_render` reports the available engines when an id is unknown.
- Long Cycles renders can exceed the default timeout; raise `timeoutMs` per call.

## Verification

Run the standalone harness against a fake Cordis context from the workspace root:

```sh
node dsh-blender-plugin/test/harness.mjs
```

It creates and saves a scene, exports glTF, inspects it, renders a PNG, and checks Python tracebacks, missing files, and unknown engines. The same flows were also exercised through the installed Harness tools.
