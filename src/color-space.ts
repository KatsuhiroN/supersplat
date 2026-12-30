// The colour space a layer's gaussians were trained in. The renderer decodes
// each gaussian's evaluated colour from it to sRGB (see color-space-chunk).
// This interprets the data for display only: the stored coefficients, and
// anything exported from them, stay in the source space.
const COLOR_SPACES = ['srgb', 'ap0-linear', 'slog3-sgamut3cine'] as const;

type ColorSpace = (typeof COLOR_SPACES)[number];

// the shaders' value for a colour space, see sourceToSrgb in color-space-chunk
const colorSpaceIndex = (space: ColorSpace) => COLOR_SPACES.indexOf(space);

// documents saved before colour spaces existed, or naming one this version
// doesn't know, read as sRGB
const parseColorSpace = (value: unknown): ColorSpace => {
    return COLOR_SPACES.includes(value as ColorSpace) ? (value as ColorSpace) : 'srgb';
};

export { COLOR_SPACES, colorSpaceIndex, parseColorSpace };
export type { ColorSpace };
