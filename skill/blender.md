# Blender headless workflows

Use the `blender_*` tools to build, inspect, render, and export 3D scenes. Every call starts a fresh Blender process in background mode (`blender --background`); nothing is shown on screen, and state does not carry over between calls. Persist progress by saving a `.blend` file or by rebuilding the scene in each script.

## Recommended loop

1. `blender_inspect` on an existing `.blend` to learn object, collection, material, camera, and render-setting names before editing.
2. `blender_run` with Python to build or change the scene and save it (or to export assets).
3. `blender_render` to render one frame to an image path.
4. `read_image` on the returned path to check the result, then iterate on small renders (for example 640x360) and raise resolution only for the final pass.

## Writing Python for `blender_run`

- `import bpy` works; the script runs inside Blender. `print()` output is returned to you.
- Paths: use absolute paths. Blender's working directory is the session workspace, but relative output paths are a common source of confusion.
- Arguments after `--` reach the script as `sys.argv`; `args` on the tool is appended there.
- A Python exception fails the process with exit code 1 and a traceback in `stderr`.
- Background mode has no 3D viewport. Viewport-only operators (`bpy.ops.view3d.*`, some `bpy.ops.object.*` that need a view) raise "context is incorrect". Prefer the data API; when using an operator, first make selection and the active object explicit:

```python
obj.select_set(True)
bpy.context.view_layer.objects.active = obj
```

- After changing transforms, call `bpy.context.view_layer.update()` before reading `matrix_world`, `dimensions`, or bounding boxes.
- Rotations are radians. Default scenes come from factory settings: one Cube, Light, and Camera. Remove the cube with `bpy.data.objects.remove(obj, do_unlink=True)`.

## Common recipes

```python
import bpy

# Primitives and transforms
bpy.ops.mesh.primitive_uv_sphere_add(radius=1.0, location=(0, 0, 1))
obj = bpy.context.object
obj.scale = (1.0, 1.0, 0.6)
obj.rotation_euler = (0.0, 0.0, 0.78)

# Material (Principled BSDF input names)
mat = bpy.data.materials.new('Paint')
mat.use_nodes = True
bsdf = mat.node_tree.nodes['Principled BSDF']
bsdf.inputs['Base Color'].default_value = (0.80, 0.35, 0.10, 1.0)
bsdf.inputs['Roughness'].default_value = 0.35
bsdf.inputs['Metallic'].default_value = 0.0
obj.data.materials.append(mat)

# Light
light_data = bpy.data.lights.new('Key', 'AREA')
light_data.energy = 400
light = bpy.data.objects.new('Key', light_data)
light.location = (3, -3, 5)
bpy.context.scene.collection.objects.link(light)

# Point a camera at a target (no operator needed)
import mathutils
cam = bpy.data.objects['Camera']
target = mathutils.Vector((0, 0, 1))
cam.rotation_euler = (target - cam.location).to_track_quat('-Z', 'Y').to_euler()

# Smooth shading without operators (stable across versions)
for poly in obj.data.polygons:
    poly.use_smooth = True

# Save and export
bpy.ops.wm.save_as_mainfile(filepath='/abs/scene.blend')
bpy.ops.export_scene.gltf(filepath='/abs/scene.glb', export_format='GLB', export_apply=True)
bpy.ops.export_scene.fbx(filepath='/abs/scene.fbx')
```

`bpy.ops.import_scene.gltf(filepath=...)` imports glTF assets. glTF, FBX, OBJ, STL, and PLY exporters are bundled addons and work with `--factory-startup`; user-installed addons do not unless `factoryStartup` is false.

## Animation in Blender 5.x

`obj.keyframe_insert('rotation_euler', frame=1)` still works, but `Action.fcurves` is gone: actions are layered, with one channelbag per slot. Reach curves through the layers:

```python
action = obj.animation_data.action
for layer in action.layers:
    for strip in layer.strips:
        for bag in strip.channelbags:
            for fcurve in bag.fcurves:
                for point in fcurve.keyframe_points:
                    point.interpolation = 'LINEAR'
```

Older scripts that loop over `action.fcurves` fail with `AttributeError` on Blender 5.x.

## Rendering facts (Blender 5.x)

- Engine ids are `BLENDER_EEVEE`, `BLENDER_WORKBENCH`, and `CYCLES`. Blender 4.2–4.x used `BLENDER_EEVEE_NEXT`; passing an engine id the build does not know fails. When unsure, list them:

```python
print([item.identifier for item in bpy.types.RenderSettings.bl_rna.properties['engine'].enum_items])
```

- EEVEE is a good default for quick previews; `CYCLES` needs more time and samples; `BLENDER_WORKBENCH` is fastest for geometry checks but ignores materials.
- Samples: Cycles uses `scene.cycles.samples`, EEVEE uses `scene.eevee.taa_render_samples`; `blender_render`'s `samples` option sets the right one for the active engine.
- Camera framing and lens come from the `.blend`. Set the camera by object name with `blender_render`'s `camera` option, or add and position one in a script.

## Exporting instead of rendering

`blender_run` is the export path: save `.blend` with `bpy.ops.wm.save_as_mainfile`, or export with `bpy.ops.export_scene.gltf` / `.fbx` / `.obj` / `.stl` / `.ply`. glTF uses Y-up by default; pass exporter options when the consumer expects another axis convention.

## Troubleshooting

- "Blender executable not found": set the bundle's `blenderPath` config or the `BLENDER_PATH` environment variable.
- Nonzero exit: read the returned `stderr` traceback; it names the failing line in your script.
- Timeout: raise `timeoutMs` on the call for heavy Cycles renders; the default is 300000 ms.
- Empty or black render: confirm the scene has a camera and lights, and that the camera points at the subject. `blender_inspect` reports both.
