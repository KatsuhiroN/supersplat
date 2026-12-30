// Source colour space -> display-referred sRGB, shared by the viewport's
// projector and the reference renderer. space is colorSpaceIndex() in
// src/color-space.ts: 0 sRGB, 1 ACES2065-1 (AP0, linear), 2 S-Log3 / S-Gamut3.Cine.
//
// It runs per gaussian, after SH and the colour grade and before blending, where
// the output tone mapping also runs. The matrices take each space's linear RGB to
// linear Rec.709 / sRGB: AP0 adapted from the ACES white to D65 (Bradford),
// S-Gamut3.Cine already D65. The result is not limited to 1, so tone mapping can
// still bring highlights back, but to 8, the most the projector's cache holds:
// a stray S-Log3 code value would otherwise decode to an enormous one.
const colorSpaceWGSL = /* wgsl */ `
fn slog3ToLinear(code: vec3f) -> vec3f {
    // Sony's S-Log3 to scene-linear reflection, 0.18 = mid grey
    let c = min(code, vec3f(2.0)) * 1023.0;
    let high = pow(vec3f(10.0), (c - 420.0) / 261.5) * 0.19 - 0.01;
    let low = (c - 95.0) * (0.01125 / 76.2102946929);
    return select(low, high, c >= vec3f(171.2102946929));
}

fn sourceToSrgb(color: vec3f, space: u32) -> vec3f {
    if (space == 0u) {
        return color;
    }
    var linear: vec3f;
    if (space == 1u) {
        linear = vec3f(
            dot(color, vec3f(2.5216861867, -1.1341309882, -0.3875551985)),
            dot(color, vec3f(-0.2764799142, 1.3727190877, -0.0962391734)),
            dot(color, vec3f(-0.0153780650, -0.1529753359, 1.1683534008))
        );
    } else {
        let scene = slog3ToLinear(color);
        linear = vec3f(
            dot(scene, vec3f(1.6269474097, -0.5401385389, -0.0868088709)),
            dot(scene, vec3f(-0.1785155271, 1.4179409275, -0.2394254003)),
            dot(scene, vec3f(-0.0444361150, -0.1959199662, 1.2403560812))
        );
    }
    let c = max(linear, vec3f(0.0));
    let encoded = select(1.055 * pow(c, vec3f(1.0 / 2.4)) - 0.055, c * 12.92, c <= vec3f(0.0031308));
    return min(encoded, vec3f(8.0));
}`;

export { colorSpaceWGSL };
