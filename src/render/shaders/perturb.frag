#version 300 es
// Perturbation rendering for deep zoom. The maths, and the CPU version this
// is ported from, are in src/math/reference-orbit.ts and src/math/perturbation.ts.
//
// Each pixel iterates δ = z − Z against a reference orbit Z (a texture),
//   δ ← δ (2Z + δ) + δc,
// rebasing onto the reference that starts at 0 whenever |z| < |δ| or the
// reference runs out.
//
// Below about 2^-60, δ would underflow float32, so it is held as a
// float-with-exponent ("FE": vec2 mantissa with max-abs in [0.5, 1) and a
// shared int exponent). Once |δ| > 2^-50, the pixel switches to plain
// float32 arithmetic, which is much faster.
//
// Bilinear approximation (src/math/bla.ts): where |δ| is below a node's
// validity radius R, 2^j iterations are replaced by one step
//   δ ← A δ + B δc,
// with A, B and R from a table (uBla). Steps are aligned: at reference index
// m, a level-j step exists if 2^j divides m − 1. R never grows with the
// level, so the lookup checks the lowest stored level and climbs while the
// next one is valid too.
precision highp float;
precision highp int;
precision highp sampler2D;

uniform vec2 uOrigin;          // where the anchor lies, in gl_FragCoord pixels
uniform float uPixelMant;      // pixel size = uPixelMant · 2^uPixelExp
uniform int uPixelExp;
uniform vec2 uRefOffsetMant;   // anchor − reference point, as FE
uniform int uRefOffsetExp;
uniform int uKind;             // 0 = Mandelbrot (δc = pixel), 1 = Julia (δz₀ = pixel)
uniform int uMaxIter;
uniform sampler2D uOrbit;      // RGBA32F: (re mantissa, im mantissa, exponent, 0)
uniform int uOrbitWidth;
uniform int uLenA;
uniform int uStartB;
uniform int uLenB;
// BLA table (RGBA32F, two texels per node; layout in src/math/bla.ts).
const int BLA_MAX_LEVELS = 24;  // = BLA_MAX_LEVELS in bla.ts
uniform sampler2D uBla;
uniform int uBlaOn;
uniform int uBlaWidth;
uniform int uBlaMinLevel;
uniform int uBlaLevelsA;
uniform int uBlaLevelsB;
uniform int uBlaStartA[BLA_MAX_LEVELS];  // node index of each stored level
uniform int uBlaStartB[BLA_MAX_LEVELS];

out vec4 outColor;

#include "colour"

const int FE_ZERO_EXP = -100000;
const float LN2 = 0.6931471805599453;

struct FE {
  vec2 m;
  int e;
};

// 2^e as a float, for e in the normal float32 range (0 below it).
float exp2i(int e) {
  if (e < -126) return 0.0;
  return intBitsToFloat((min(e, 127) + 127) << 23);
}

// v · 2^e for any e (split in two so intermediate scales stay representable).
vec2 scale2(vec2 v, int e) {
  int h = e / 2;
  return v * exp2i(h) * exp2i(e - h);
}

FE feNorm(FE a) {
  float big = max(abs(a.m.x), abs(a.m.y));
  if (big == 0.0) return FE(vec2(0.0), FE_ZERO_EXP);
  int k = ((floatBitsToInt(big) >> 23) & 0xff) - 126;
  return FE(scale2(a.m, -k), a.e + k);
}

FE feAdd(FE a, FE b) {
  if (a.e < b.e) {
    FE t = a;
    a = b;
    b = t;
  }
  int d = b.e - a.e;
  if (d < -60) return a;
  return feNorm(FE(a.m + scale2(b.m, d), a.e));
}

vec2 cmul(vec2 a, vec2 b) {
  return vec2(a.x * b.x - a.y * b.y, a.x * b.y + a.y * b.x);
}

FE feMul(FE a, FE b) {
  return feNorm(FE(cmul(a.m, b.m), a.e + b.e));
}

// log2|a| (a huge negative number for zero; log2(0) is undefined in GLSL).
float feLog2(FE a) {
  float l = length(a.m);
  return l == 0.0 ? -1e30 : log2(l) + float(a.e);
}

vec2 feToFloat(FE a) {
  return scale2(a.m, a.e);
}

FE refAt(int i) {
  vec4 t = texelFetch(uOrbit, ivec2(i % uOrbitWidth, i / uOrbitWidth), 0);
  return FE(t.xy, int(t.z));
}

vec4 blaTexel(int t) {
  return texelFetch(uBla, ivec2(t % uBlaWidth, t / uBlaWidth), 0);
}

const int FAST_ABOVE = -50;  // switch to float32 once δ's exponent exceeds this
const int SLOW_BELOW = -60;  // and back to FE if it falls below this

void main() {
  vec2 off = gl_FragCoord.xy - uOrigin;
  FE pixel = feAdd(FE(uRefOffsetMant, uRefOffsetExp), feNorm(FE(off * uPixelMant, uPixelExp)));
  // (GLSL ES doesn't allow ?: on structs.)
  FE dc = FE(vec2(0.0), FE_ZERO_EXP);
  FE dz = dc;
  if (uKind == 0) {
    dc = pixel;
  } else {
    dz = pixel;
  }
  vec2 dcf = feToFloat(dc);

  int base = 0;
  int len = uLenA;
  int m = 0;
  FE Z = refAt(0);

  // Mandelbrot starts with δ = 0, so judge by δc which δ becomes after one step.
  bool fast = max(dz.e, dc.e) > FAST_ABOVE;
  vec2 d = feToFloat(dz);
  float r2 = uBailout * uBailout;
  float log2R = log2(uBailout);
  bool escaped = false;
  float logZ = 0.0;
  int n = 0;

  int lowMask = (1 << uBlaMinLevel) - 1;
  float slow = exp2i(SLOW_BELOW);

  while (n < uMaxIter) {
    // The longest valid BLA step from here: node index and length (0: none).
    int node = -1;
    int size = 0;
    if (uBlaOn != 0 && m >= 1 && ((m - 1) & lowMask) == 0) {
      bool orbitB = base != 0;
      int levels = orbitB ? uBlaLevelsB : uBlaLevelsA;
      int leaves = len - 2;
      float dd = fast ? dot(d, d) : 0.0;
      float ld = fast ? 0.0 : feLog2(dz);
      for (int i = 0; i < levels; i++) {
        int j = uBlaMinLevel + i;
        int s = 1 << j;
        if (((m - 1) & (s - 1)) != 0) break;
        int k = (m - 1) >> j;
        if (k >= (leaves >> j) || n + s > uMaxIter) break;
        int nd = (orbitB ? uBlaStartB[i] : uBlaStartA[i]) + k;
        vec4 t0 = blaTexel(2 * nd);
        if (!(fast ? dd < t0.x * t0.x : ld < t0.y)) break;
        node = nd;
        size = s;
      }
    }
    FE A = FE(vec2(0.0), 0);
    FE B = A;
    if (size > 0) {
      vec4 t0 = blaTexel(2 * node);
      vec4 t1 = blaTexel(2 * node + 1);
      A = FE(t1.xy, int(t0.z));
      B = FE(t1.zw, int(t0.w));
      n += size;
      m += size;
    }
    if (fast) {
      if (size > 0) {
        FE bdc = feMul(B, dc);
        d = cmul(scale2(A.m, A.e), d) + scale2(bdc.m, bdc.e);
      } else {
        n++;
        vec2 Zf = scale2(Z.m, Z.e);
        d = cmul(d, 2.0 * Zf + d) + dcf;
        m++;
      }
      Z = refAt(base + m);
      vec2 z = scale2(Z.m, Z.e) + d;
      float z2 = dot(z, z);
      if (z2 > r2) {
        escaped = true;
        logZ = 0.5 * log(z2);
        break;
      }
      if (z2 < dot(d, d) || m >= len - 1) {
        d = z;
        base = uStartB;
        len = uLenB;
        m = 0;
        Z = refAt(base);
        if (max(abs(d.x), abs(d.y)) < slow) {
          fast = false;
          dz = feNorm(FE(d, 0));
        }
      } else if (size > 0 && max(abs(d.x), abs(d.y)) < slow) {
        // A BLA step can shrink δ a long way (|A| < 1): keep it representable.
        fast = false;
        dz = feNorm(FE(d, 0));
      }
    } else {
      if (size > 0) {
        dz = feAdd(feMul(A, dz), feMul(B, dc));
      } else {
        n++;
        dz = feAdd(feMul(dz, feAdd(FE(2.0 * Z.m, Z.e), dz)), dc);
        m++;
      }
      Z = refAt(base + m);
      FE z = feAdd(Z, dz);
      float lz = feLog2(z);
      if (lz > log2R) {
        escaped = true;
        logZ = lz * LN2;
        break;
      }
      if (lz < feLog2(dz) || m >= len - 1) {
        dz = z;
        base = uStartB;
        len = uLenB;
        m = 0;
        Z = refAt(base);
      }
      if (dz.e > FAST_ABOVE) {
        fast = true;
        d = feToFloat(dz);
      }
    }
  }
  outColor = vec4(colourFor(escaped, n, logZ), 1.0);
}
