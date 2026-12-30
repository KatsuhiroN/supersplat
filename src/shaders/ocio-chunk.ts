// Looks a colour up in its layer's OpenColorIO table, from the layer's colour space
// to the display (see src/ocio.ts). Shared by the viewport's projector and the
// reference renderer. It runs per gaussian, after SH and the colour grade and
// before blending, where the engine's tone mapping also runs.

// a layer's mode: untouched, looked up as it is, or, for scene-linear spaces,
// through a log shaper spanning 0 to SHAPER_MAX. The shaper's offset spends fewer
// table points on the deepest shadows
const OCIO_OFF = 0;
const OCIO_DIRECT = 1;
const OCIO_SHAPED = 2;
const SHAPER_OFFSET = 0.008;
const SHAPER_MAX = 128;

// requires an `ocioLut: texture_3d<f32>` binding in scope
const ocioLookupWGSL = /* wgsl */ `
// tetrahedral interpolation, which keeps neutrals neutral
fn ocioLookup(color: vec3f, mode: u32) -> vec3f {
    if (mode == ${OCIO_OFF}u) {
        return color;
    }
    let offset = f32(${SHAPER_OFFSET});
    let top = f32(${SHAPER_MAX});
    let coord = select(color, log2(max(color, vec3f(0.0)) / offset + 1.0) / log2(top / offset + 1.0), mode == ${OCIO_SHAPED}u);
    let last = i32(textureDimensions(ocioLut).x) - 1;
    let p = clamp(coord, vec3f(0.0), vec3f(1.0)) * f32(last);
    let i = min(vec3i(p), vec3i(last - 1));
    let f = p - vec3f(i);
    // from the cell's near corner to its far one along the axes, largest
    // fraction first
    var a: vec3i;
    var b: vec3i;
    var s: vec3f;
    if (f.r >= f.g) {
        if (f.g >= f.b) {
            a = vec3i(1, 0, 0); b = vec3i(1, 1, 0); s = f.rgb;
        } else if (f.r >= f.b) {
            a = vec3i(1, 0, 0); b = vec3i(1, 0, 1); s = f.rbg;
        } else {
            a = vec3i(0, 0, 1); b = vec3i(1, 0, 1); s = f.brg;
        }
    } else if (f.b >= f.g) {
        a = vec3i(0, 0, 1); b = vec3i(0, 1, 1); s = f.bgr;
    } else if (f.b >= f.r) {
        a = vec3i(0, 1, 0); b = vec3i(0, 1, 1); s = f.gbr;
    } else {
        a = vec3i(0, 1, 0); b = vec3i(1, 1, 0); s = f.grb;
    }
    return (1.0 - s.x) * textureLoad(ocioLut, i, 0).rgb
        + (s.x - s.y) * textureLoad(ocioLut, i + a, 0).rgb
        + (s.y - s.z) * textureLoad(ocioLut, i + b, 0).rgb
        + s.z * textureLoad(ocioLut, i + vec3i(1), 0).rgb;
}`;

export { ocioLookupWGSL, OCIO_OFF, OCIO_DIRECT, OCIO_SHAPED, SHAPER_MAX, SHAPER_OFFSET };
