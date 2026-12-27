import bpy
from geometry import static_variants

bpy.ops.mesh.primitive_ico_sphere_add(subdivisions=3)
obj = bpy.context.object
obj.name = "Stone"
static_variants(obj, ratios=[0.5, 0.25], collision=True)
