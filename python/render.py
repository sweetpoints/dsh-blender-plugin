"""Render one frame headlessly and report the result as a marker line.

Invoked by the DSH Blender plugin as:
    blender --background [--factory-startup] [scene.blend] --python-exit-code 1 \
        -P render.py -- /path/to/job.json
"""

import json
import sys
import time

import bpy

job = json.loads(open(sys.argv[-1], 'r', encoding='utf-8').read())
scene = bpy.context.scene
render = scene.render

engine = job.get('engine')
if engine:
    # Assign directly: Blender's RNA enum list is incomplete for a loaded file,
    # but the setter accepts every engine the build registers and its error
    # message names them.
    try:
        render.engine = engine
    except (TypeError, ValueError) as error:
        raise RuntimeError(
            'render engine %r is unavailable in this Blender build. %s' % (engine, error)
        )

if job.get('width'):
    render.resolution_x = int(job['width'])
if job.get('height'):
    render.resolution_y = int(job['height'])

if job.get('samples') is not None:
    samples = int(job['samples'])
    if render.engine == 'CYCLES' and hasattr(scene, 'cycles'):
        scene.cycles.samples = samples
    elif hasattr(scene, 'eevee'):
        for attribute in ('taa_render_samples', 'taa_samples'):
            if hasattr(scene.eevee, attribute):
                setattr(scene.eevee, attribute, samples)
                break

if job.get('transparent'):
    render.film_transparent = True

camera = job.get('camera')
if camera:
    target = bpy.data.objects.get(camera)
    if target is None:
        raise RuntimeError('no object named %r; use blender_inspect to list cameras' % camera)
    if target.type != 'CAMERA':
        raise RuntimeError('object %r is a %s, not a camera' % (camera, target.type))
    scene.camera = target

if scene.camera is None:
    raise RuntimeError('the scene has no active camera; add one or pass the camera option')

frame = int(job.get('frame') if job.get('frame') is not None else scene.frame_current)
scene.frame_set(frame)

render.filepath = job['output']
render.image_settings.file_format = job.get('format') or 'PNG'
if render.image_settings.file_format == 'JPEG':
    render.image_settings.quality = 92

started = time.time()
bpy.ops.render.render(write_still=True)
elapsed = time.time() - started

percentage = render.resolution_percentage / 100.0
result = {
    'path': job['output'],
    'width': int(round(render.resolution_x * percentage)),
    'height': int(round(render.resolution_y * percentage)),
    'engine': render.engine,
    'frame': frame,
    'blender': bpy.app.version_string,
    'renderSeconds': round(elapsed, 3),
}
print('DSH_BLENDER_RESULT ' + json.dumps(result))
