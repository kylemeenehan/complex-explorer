#version 300 es
// Draws the previously displayed image moved and scaled to the current view,
// as a placeholder while the new view renders. The mapping comes from
// reprojection() in src/math/viewport.ts, converted to GL's y-up pixels.
precision highp float;

uniform sampler2D uPrevious;
uniform vec2 uResolution;  // target size in device pixels (same as the image)
uniform float uScale;      // image pixels per target pixel
uniform vec2 uShift;       // target centre relative to image centre, image pixels

out vec4 outColor;

void main() {
  vec2 q = uShift + (gl_FragCoord.xy - 0.5 * uResolution) * uScale + 0.5 * uResolution;
  if (any(lessThan(q, vec2(0.0))) || any(greaterThan(q, uResolution))) {
    outColor = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }
  outColor = texture(uPrevious, q / uResolution);
}
