"""Summarize the open .blend file as one JSON marker line.

Invoked by the DSH Blender plugin as:
    blender --background [--factory-startup] scene.blend --python-exit-code 1 \
        -P inspect.py -- /path/to/job.json
"""

import json
import sys

import bpy

job = json.loads(open(sys.argv[-1], 'r', encoding='utf-8').read())
max_objects = int(job.get('maxObjects') or 200)
max_names = int(job.get('maxNames') or 200)


def rounded(values, digits=4):
    numbers = []
    for value in values:
        number = round(float(value), digits)
        # JSON has no negative zero; normalizing keeps the value lossless.
        numbers.append(0.0 if number == 0 else number)
    return numbers


def rounded_scalar(value, digits=3):
    number = round(float(value), digits)
    return 0.0 if number == 0 else number


def names_of(blocks):
    names = [block.name for block in blocks]
    return names[:max_names], len(names)


scene = bpy.context.scene
objects = []
for obj in scene.objects:
    entry = {
        'name': obj.name,
        'type': obj.type,
        'location': rounded(obj.location),
        'rotation': rounded(obj.rotation_euler),
        'scale': rounded(obj.scale),
        'dimensions': rounded(obj.dimensions),
        'parent': obj.parent.name if obj.parent is not None else None,
        'hidden': bool(obj.hide_render),
        'collections': [collection.name for collection in obj.users_collection],
    }
    materials = [slot.material.name for slot in obj.material_slots if slot.material is not None]
    if materials:
        entry['materials'] = materials
    if obj.type == 'MESH' and obj.data is not None:
        entry['vertices'] = len(obj.data.vertices)
        entry['polygons'] = len(obj.data.polygons)
    if obj.type == 'CAMERA' and obj.data is not None:
        entry['lens'] = rounded_scalar(obj.data.lens)
    if obj.type == 'LIGHT' and obj.data is not None:
        entry['lightType'] = obj.data.type
        entry['energy'] = rounded_scalar(obj.data.energy)
    objects.append(entry)

collection_names, collection_total = names_of(bpy.data.collections)
material_names, material_total = names_of(bpy.data.materials)
image_names, image_total = names_of(bpy.data.images)
action_names, action_total = names_of(bpy.data.actions)

render = scene.render
summary = {
    'file': job.get('file') or bpy.data.filepath,
    'blender': bpy.app.version_string,
    'scene': {
        'name': scene.name,
        'frameStart': scene.frame_start,
        'frameEnd': scene.frame_end,
        'frameCurrent': scene.frame_current,
        'fps': scene.render.fps,
        'engine': render.engine,
        'resolution': [render.resolution_x, render.resolution_y],
        'resolutionPercentage': render.resolution_percentage,
        'transparent': bool(render.film_transparent),
        'activeCamera': scene.camera.name if scene.camera is not None else None,
        'world': scene.world.name if scene.world is not None else None,
    },
    'scenes': [item.name for item in bpy.data.scenes],
    'unitSystem': scene.unit_settings.system,
    'unitScale': rounded_scalar(scene.unit_settings.scale_length, 6),
    'objects': objects[:max_objects],
    'objectTotal': len(objects),
    'collections': collection_names,
    'collectionTotal': collection_total,
    'materials': material_names,
    'materialTotal': material_total,
    'images': image_names,
    'imageTotal': image_total,
    'actions': action_names,
    'actionTotal': action_total,
    'dataBlocks': {
        'objects': len(bpy.data.objects),
        'meshes': len(bpy.data.meshes),
        'materials': len(bpy.data.materials),
        'cameras': len(bpy.data.cameras),
        'lights': len(bpy.data.lights),
        'nodeGroups': len(bpy.data.node_groups),
    },
}
print('DSH_BLENDER_RESULT ' + json.dumps(summary, ensure_ascii=False))
