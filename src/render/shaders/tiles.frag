#version 300 es
// Samples a cached tile. Unfinished parts of a slot are transparent, so
// whatever was drawn beneath shows through (premultiplied blending).
precision highp float;
precision highp sampler2DArray;

uniform sampler2DArray uAtlas;
in vec3 vUv;
out vec4 outColor;

void main() {
  outColor = texture(uAtlas, vUv);
}
