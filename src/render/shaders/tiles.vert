#version 300 es
// One instance per cached tile: places the tile's interior on the canvas
// (moved and scaled to the current view) and maps it to its atlas slot.
// The slot stores the tile upright with a one-texel apron (see
// src/render/tile-cache.ts), so its interior spans texels
// [slot + 1, slot + 1 + tile) on both axes, top row highest.
precision highp float;

layout(location = 1) in vec2 aScreen;  // tile's top-left corner, canvas pixels (y down)
layout(location = 2) in vec3 aSlot;    // slot's lower-left texel (x, y) and layer

uniform vec2 uCanvas;     // canvas size in device pixels
uniform float uSpan;      // canvas pixels per tile side
uniform float uTile;      // texels per tile side
uniform float uLayerSide; // texels per layer side

out vec3 vUv;

void main() {
  vec2 q = vec2(float(gl_VertexID & 1), float(gl_VertexID >> 1));
  vec2 p = aScreen + q * uSpan;
  gl_Position = vec4(p.x / uCanvas.x * 2.0 - 1.0, 1.0 - p.y / uCanvas.y * 2.0, 0.0, 1.0);
  vec2 t = aSlot.xy + 1.0 + vec2(q.x, 1.0 - q.y) * uTile;
  vUv = vec3(t / uLayerSide, aSlot.z);
}
