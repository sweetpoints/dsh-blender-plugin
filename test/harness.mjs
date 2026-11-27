/**
 * Standalone harness for the Blender bundle: registers the plugin against a
 * fake Cordis context and exercises each tool end to end.
 */
import { mkdtempSync, writeFileSync, existsSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tools = new Map()
const ctx = {
  tools: {
    register(definition) {
      tools.set(definition.name, definition)
      return () => tools.delete(definition.name)
    },
  },
  workingDirectory: {
    defaultDirectory: process.cwd(),
    ensure: async () => process.cwd(),
  },
  get: () => undefined,
  logger: { warn() {} },
}

const { apply } = await import('../index.js')
apply(ctx, {})

console.log('TOOLS', [...tools.keys()])
for (const tool of tools.values()) {
  const ok = tool.output && tool.output.schema && typeof tool.output.render === 'function' && typeof tool.execute === 'function'
  console.log('DEF', tool.name, ok ? 'ok' : 'MISSING PIECES', 'params:', JSON.stringify(tool.parameters).length, 'chars')
}

const exec = { signal: new AbortController().signal, agent: undefined, arguments: {} }

async function call(name, args) {
  const tool = tools.get(name)
  try {
    const value = await tool.execute(args, exec)
    const content = tool.output.render(args, value)
    console.log(`\n=== ${name} OK ===`)
    console.log(content.map(block => block.text).join('\n').slice(0, 1200))
    return { ok: true, value }
  } catch (error) {
    console.log(`\n=== ${name} FAILED ===`)
    console.log(String(error && error.message).slice(0, 1500))
    return { ok: false, error }
  }
}

const work = mkdtempSync(join(tmpdir(), 'blender-harness-'))
const sceneFile = join(work, 'scene.blend')

let failures = 0
const expect = (label, condition) => {
  console.log('CHECK', label, condition ? 'PASS' : 'FAIL')
  if (!condition) failures += 1
}

// 1. Python execution
const version = await call('blender_run', { code: 'import bpy\nprint("VERSION", bpy.app.version_string)' })
expect('run reports Blender version', version.ok && /VERSION 5\./.test(version.value.stdout))

// 2. Build, save, and export a scene
const build = await call('blender_run', {
  code: `
import bpy
for obj in list(bpy.data.objects):
    bpy.data.objects.remove(obj, do_unlink=True)
bpy.ops.mesh.primitive_uv_sphere_add(radius=1.0, location=(0, 0, 1))
sphere = bpy.context.object
sphere.name = 'Ball'
mat = bpy.data.materials.new('Paint')
mat.use_nodes = True
mat.node_tree.nodes['Principled BSDF'].inputs['Base Color'].default_value = (0.9, 0.3, 0.1, 1.0)
sphere.data.materials.append(mat)
light_data = bpy.data.lights.new('Key', 'AREA')
light_data.energy = 500
light = bpy.data.objects.new('Key', light_data)
light.location = (3, -3, 5)
bpy.context.scene.collection.objects.link(light)
import mathutils
cam = bpy.data.objects.new('Camera', bpy.data.cameras.new('Camera'))
bpy.context.scene.collection.objects.link(cam)
cam.location = (6, -6, 4)
target = mathutils.Vector((0, 0, 1))
cam.rotation_euler = (target - cam.location).to_track_quat('-Z', 'Y').to_euler()
bpy.context.scene.camera = cam
bpy.ops.wm.save_as_mainfile(filepath=${JSON.stringify(sceneFile)})
bpy.ops.export_scene.gltf(filepath=${JSON.stringify(join(work, 'scene.glb'))}, export_format='GLB')
print('BUILD_OK')
`,
})
expect('scene built and saved', build.ok && build.value.stdout.includes('BUILD_OK') && existsSync(sceneFile))
expect('glTF exported', existsSync(join(work, 'scene.glb')))

// 3. Inspect
const inspected = await call('blender_inspect', { blend: sceneFile })
const summary = inspected.value
expect('inspect finds the sphere', inspected.ok && summary.objects.some(object => object.name === 'Ball' && object.type === 'MESH'))
expect('inspect reports the camera', inspected.ok && summary.scene.activeCamera === 'Camera')
expect('inspect reports the material', inspected.ok && summary.materials.includes('Paint'))
expect('inspect reports object total', inspected.ok && summary.objectTotal >= 3)

// 4. Render
const output = join(work, 'render.png')
const rendered = await call('blender_render', { blend: sceneFile, output, width: 320, height: 200, samples: 8 })
expect('render wrote a PNG', rendered.ok && existsSync(output) && statSync(output).size > 1000)
expect('render reports dimensions', rendered.ok && rendered.value.width === 320 && rendered.value.height === 200)

// 4b. Orthographic QC views
const views = await call('blender_views', {
  blend: 'blender-demo/suzanne.blend',
  views: ['front', 'right'],
  width: 320,
  height: 320,
  output: 'blender-demo/qc-views',
  exclude: ['Backdrop', 'Floor'],
})
expect('QC views rendered', views.ok && views.value.views.length === 2 && existsSync(views.value.views[0].path))
expect('QC view bounds reported', views.ok && Array.isArray(views.value.bounds.size) && views.value.bounds.size.length === 3)

// 5. Python failure surfaces stderr
const broken = await call('blender_run', { code: 'raise RuntimeError("boom-marker")' })
expect('python exception is reported', !broken.ok && /boom-marker/.test(broken.error.message) && /Traceback/.test(broken.error.message))

// 6. Missing scene
const missing = await call('blender_inspect', { blend: join(work, 'nope.blend') })
expect('missing blend is reported', !missing.ok && /no such \.blend file/.test(missing.error.message))

// 7. Unknown engine
const badEngine = await call('blender_render', { blend: sceneFile, output: join(work, 'bad.png'), engine: 'NOPE' })
expect('unknown engine is reported', !badEngine.ok && /unavailable/.test(badEngine.error.message))

// 8. Timing metadata
expect('run reports duration', version.ok && Number.isInteger(version.value.durationMs) && version.value.durationMs > 0)

console.log('\nWORK DIR', work)
console.log(failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`)
process.exit(failures === 0 ? 0 : 1)
