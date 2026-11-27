"""Render orthographic QC views of a scene.

Used by the blender_views tool to check silhouette, proportions, and placement
without relying on a single beauty render.

    blender --background [--factory-startup] scene.blend --python-exit-code 1 \
        -P views.py -- /path/to/job.json
"""

import json
import os
import sys

import bpy
from mathutils import Vector

job = json.loads(open(sys.argv[-1], 'r', encoding='utf-8').read())
out_dir = job['outputDir']
os.makedirs(out_dir, exist_ok=True)
width = int(job.get('width') or 768)
height = int(job.get('height') or 768)

scene = bpy.context.scene
depsgraph = bpy.context.evaluated_depsgraph_get()

wanted = job.get('object')
if wanted:
    target = bpy.data.objects.get(wanted)
    if target is None:
        raise RuntimeError('no object named %r' % wanted)
    objects = [target]
else:
    excluded = set(job.get('exclude') or [])
    objects = [
        obj for obj in scene.objects
        if obj.type == 'MESH' and obj.visible_get() and obj.name not in excluded
    ]

if not objects:
    raise RuntimeError('no visible mesh objects to frame')

minimum = Vector((float('inf'),) * 3)
maximum = Vector((-float('inf'),) * 3)
for obj in objects:
    for corner in obj.bound_box:
        point = obj.matrix_world @ Vector(corner)
        minimum = Vector((min(minimum.x, point.x), min(minimum.y, point.y), min(minimum.z, point.z)))
        maximum = Vector((max(maximum.x, point.x), max(maximum.y, point.y), max(maximum.z, point.z)))

center = (minimum + maximum) / 2.0
size = maximum - minimum
span = max(size.x, size.y, size.z)
if span <= 0:
    raise RuntimeError('framed objects have zero extent')

DIRECTIONS = {
    'front': (0.0, -1.0, 0.0),
    'back': (0.0, 1.0, 0.0),
    'right': (1.0, 0.0, 0.0),
    'left': (-1.0, 0.0, 0.0),
    'top': (0.0, 0.0, 1.0),
}

views = job.get('views') or ['front', 'right', 'back', 'top']
for name in views:
    if name not in DIRECTIONS:
        raise RuntimeError('unknown view %r; expected one of %s' % (name, ', '.join(DIRECTIONS)))

scene.render.resolution_x = width
scene.render.resolution_y = height
scene.render.resolution_percentage = 100
scene.render.image_settings.file_format = 'PNG'
scene.render.film_transparent = False

original_camera = scene.camera
created = []
results = []
try:
    for name in views:
        direction = Vector(DIRECTIONS[name])
        camera_data = bpy.data.cameras.new('QC ' + name)
        camera_data.type = 'ORTHO'
        camera_data.ortho_scale = span * 1.18
        camera = bpy.data.objects.new('QC ' + name, camera_data)
        scene.collection.objects.link(camera)
        camera.location = center + direction * (span * 3.0 + 1.0)
        camera.rotation_euler = (center - camera.location).to_track_quat('-Z', 'Y').to_euler()
        scene.camera = camera
        created.append((camera, camera_data))

        path = os.path.join(out_dir, name + '.png')
        scene.render.filepath = path
        bpy.ops.render.render(write_still=True)
        results.append({'name': name, 'path': path, 'bytes': os.path.getsize(path)})
finally:
    scene.camera = original_camera
    for camera, camera_data in created:
        bpy.data.objects.remove(camera, do_unlink=True)
        bpy.data.cameras.remove(camera_data)

bounds = {
    'min': [round(value, 5) for value in minimum],
    'max': [round(value, 5) for value in maximum],
    'size': [round(value, 5) for value in size],
}
print('DSH_BLENDER_RESULT ' + json.dumps({
    'dir': out_dir,
    'views': results,
    'bounds': bounds,
    'blender': bpy.app.version_string,
    'width': width,
    'height': height,
}))
