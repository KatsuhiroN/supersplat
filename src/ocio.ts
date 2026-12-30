import type { GraphicsDevice } from 'playcanvas';
import { ADDRESS_CLAMP_TO_EDGE, FILTER_NEAREST, PIXELFORMAT_RGBA16F, FloatPacking, Texture } from 'playcanvas';

import type { Events } from './events';
import { OCIO_DIRECT, OCIO_OFF, OCIO_SHAPED, SHAPER_MAX, SHAPER_OFFSET } from './shaders/ocio-chunk';
import { i18n } from './ui/localization';

/**
 * OpenColorIO display transforms.
 *
 * OpenColorIO itself runs as a wasm module (static/lib/ocio, built from the
 * official sources by scripts/ocio/build.sh), loaded when first needed. While the
 * tone mapping is 'ocio', each layer's colours go from the layer's colour space
 * through the config's chosen display and view. The gpu can't call the module, so
 * the transform is evaluated once over a 3D table per colour space, which the
 * shaders look each gaussian's colour up in (ocioLookup in ocio-chunk).
 * This is for display only: the stored coefficients, and anything exported from
 * them, stay in the layer's colour space.
 */

type OcioModule = {
    HEAPF32: Float32Array;
    FS: {
        mkdirTree(path: string): void;
        writeFile(path: string, data: Uint8Array): void;
    };
    _malloc(bytes: number): number;
    _free(pointer: number): void;
    // each returns an error message, empty on success
    loadBuiltin(name: string): string;
    loadFile(path: string): string;
    apply(space: string, display: string, view: string, rgb: number, count: number): string;
    describe(): OcioInfo;
    canonicalName(name: string): string;
    isLinear(name: string): boolean;
};

type OcioModuleFactory = (options: { locateFile: (path: string) => string }) => Promise<OcioModule>;

type OcioInfo = {
    displays: { name: string; views: string[]; defaultView: string }[];
    defaultDisplay: string;
    colorSpaces: string[];
};

// a file of a user's config, by its path relative to the config's folder
type OcioFile = { path: string; data: Uint8Array };

// the config in use: one built into OpenColorIO, or the user's own files, of
// which `entry` is the config.ocio or .ocioz
type OcioSource = { builtin: string } | { entry: string; files: OcioFile[] };

// as saved in a document, which holds the files beside it
type OcioSettings = {
    builtin?: string;
    entry?: string;
    files?: string[];
    display: string;
    view: string;
};

const BUILTIN_CONFIGS = [
    { name: 'studio-config-v4.0.0_aces-v2.0_ocio-v2.5', label: 'ACES 2.0' },
    { name: 'studio-config-v2.2.0_aces-v1.3_ocio-v2.4', label: 'ACES 1.3' }
];

const DEFAULT_SOURCE: OcioSource = { builtin: BUILTIN_CONFIGS[0].name };

// what a config's folder can hold that OpenColorIO reads
const CONFIG_FILE = /\.(ocio|ocioz)$/i;
const OCIO_FILE =
    /\.(ocio|ocioz|3dl|cc|ccc|cdl|clf|ctf|csp|cub|cube|hdl|icc|icm|look|lut|mga|m3d|spi1d|spi3d|spimtx|vf)$/i;

// table points per axis. ACES 2.0 bends sharply at the edge of the display's
// gamut, and a coarser table shows there
const LUT_SIZE = 97;

// what sRGB images are called in a config: the current ACES ones, then ACES 1.2 and
// earlier. A layer nobody has set a colour space for is taken as one of these
const SRGB_NAMES = ['srgb_rec709_scene', 'srgb_tx', 'sRGB - Texture', 'Utility - sRGB - Texture', 'sRGB'];

let modulePromise: Promise<OcioModule> | null = null;

// The glue is a classic script, injected as a script tag, as the gsaf decoder's is
const loadModule = () => {
    modulePromise ??= new Promise<OcioModule>((resolve, reject) => {
        const script = document.createElement('script');
        script.src = new URL('static/lib/ocio/ocio.js', document.baseURI).toString();
        script.onload = () => {
            const { createOcioModule } = window as unknown as { createOcioModule: OcioModuleFactory };
            createOcioModule({
                locateFile: (p) => new URL(`static/lib/ocio/${p}`, document.baseURI).toString()
            }).then(resolve, reject);
        };
        script.onerror = () => reject(new Error('failed to load OpenColorIO'));
        document.head.appendChild(script);
    }).catch((error) => {
        // let a later attempt try again
        modulePromise = null;
        throw error;
    });
    return modulePromise;
};

class Ocio {
    private events: Events;
    private device: GraphicsDevice;
    private module: OcioModule | null = null;

    private source = DEFAULT_SOURCE;
    private display = '';
    private view = '';
    // what the loaded config offers; null until the source has been loaded
    private info: OcioInfo | null = null;

    // one table per colour space of the config, for the current display and view
    private luts = new Map<string, Texture>();
    // bound while a layer has no table
    private emptyLut: Texture;
    // loads run one at a time: the module holds a single config
    private queue: Promise<unknown> = Promise.resolve();
    private mounts = 0;
    // counts scene changes, so a load the last scene started is dropped
    private generation = 0;

    constructor(events: Events, device: GraphicsDevice) {
        this.events = events;
        this.device = device;
        this.emptyLut = this.createLut(2, new Uint16Array(2 * 2 * 2 * 4));

        events.on('camera.tonemapping', () => this.enable());
        events.on('ocio.setBuiltin', (builtin: string) => this.change({ builtin }));
        events.on('ocio.setFiles', (files: OcioFile[]) => this.setFiles(files));
        events.on('ocio.setDisplay', (display: string) => {
            if (this.info) {
                this.select(display, '');
                this.changed();
            }
        });
        events.on('ocio.setView', (view: string) => {
            if (this.info) {
                this.select(this.display, view);
                this.changed();
            }
        });
    }

    get enabled() {
        return this.events.invoke('camera.tonemapping') === 'ocio';
    }

    // the state the ui shows
    get state() {
        const { source, info, display, view } = this;
        return {
            builtin: 'builtin' in source ? source.builtin : null,
            name: 'builtin' in source ? source.builtin : source.entry.split('/').pop(),
            displays: info?.displays.map((d) => d.name) ?? [],
            views: info?.displays.find((d) => d.name === display)?.views ?? [],
            colorSpaces: info?.colorSpaces ?? [],
            display,
            view
        };
    }

    // the config's name for a layer's colour space; empty if it has none
    resolve(space: string) {
        if (!this.info) return '';
        for (const candidate of space ? [space] : SRGB_NAMES) {
            const name = this.module.canonicalName(candidate);
            if (name) return name;
        }
        return '';
    }

    // what the shaders take for a layer: its mode and table. A layer whose colour
    // space the config lacks draws untouched
    binding(space: string) {
        const name = this.enabled ? this.resolve(space) : '';
        const lut = name && this.lut(name);
        return lut
            ? { mode: this.module.isLinear(name) ? OCIO_SHAPED : OCIO_DIRECT, lut }
            : { mode: OCIO_OFF, lut: this.emptyLut };
    }

    private createLut(size: number, data: Uint16Array) {
        return new Texture(this.device, {
            name: 'ocioLut',
            width: size,
            height: size,
            depth: size,
            volume: true,
            format: PIXELFORMAT_RGBA16F,
            mipmaps: false,
            minFilter: FILTER_NEAREST,
            magFilter: FILTER_NEAREST,
            addressU: ADDRESS_CLAMP_TO_EDGE,
            addressV: ADDRESS_CLAMP_TO_EDGE,
            addressW: ADDRESS_CLAMP_TO_EDGE,
            levels: [data]
        });
    }

    // the table for one of the config's colour spaces, evaluated on first use
    private lut(name: string) {
        const existing = this.luts.get(name);
        if (existing) return existing;

        const { module } = this;
        const axis = new Float32Array(LUT_SIZE);
        const linear = module.isLinear(name);
        for (let i = 0; i < LUT_SIZE; ++i) {
            const t = i / (LUT_SIZE - 1);
            // the inverse of the shader's shaper
            axis[i] = linear ? SHAPER_OFFSET * ((SHAPER_MAX + SHAPER_OFFSET) / SHAPER_OFFSET) ** t - SHAPER_OFFSET : t;
        }

        const count = LUT_SIZE ** 3;
        const pointer = module._malloc(count * 12);
        try {
            // memory growth replaces the heap view, so take it after allocating
            let rgb = module.HEAPF32.subarray(pointer / 4, pointer / 4 + count * 3);
            let dst = 0;
            for (let b = 0; b < LUT_SIZE; ++b) {
                for (let g = 0; g < LUT_SIZE; ++g) {
                    for (let r = 0; r < LUT_SIZE; ++r) {
                        rgb[dst++] = axis[r];
                        rgb[dst++] = axis[g];
                        rgb[dst++] = axis[b];
                    }
                }
            }
            const error = module.apply(name, this.display, this.view, pointer, count);
            if (error) {
                // remembered, so a transform that fails is reported once
                console.error(`OpenColorIO: ${error}`);
                this.luts.set(name, null);
                this.report(new Error(error));
                return null;
            }
            rgb = module.HEAPF32.subarray(pointer / 4, pointer / 4 + count * 3);
            const data = new Uint16Array(count * 4);
            const one = FloatPacking.float2Half(1);
            for (let i = 0; i < count; ++i) {
                for (let k = 0; k < 3; ++k) {
                    data[i * 4 + k] = FloatPacking.float2Half(Math.min(Math.max(rgb[i * 3 + k], 0), 8));
                }
                data[i * 4 + 3] = one;
            }
            const texture = this.createLut(LUT_SIZE, data);
            this.luts.set(name, texture);
            return texture;
        } finally {
            module._free(pointer);
        }
    }

    // take a display and view, falling back to the config's defaults
    private select(display: string, view: string) {
        const { displays, defaultDisplay } = this.info;
        const found =
            displays.find((d) => d.name === display) ?? displays.find((d) => d.name === defaultDisplay) ?? displays[0];
        this.display = found?.name ?? '';
        this.view = found?.views.includes(view) ? view : (found?.defaultView ?? '');
    }

    private changed() {
        this.luts.forEach((lut) => lut?.destroy());
        this.luts.clear();
        this.events.fire('ocio.changed');
    }

    private report(error: Error) {
        this.events.invoke('showPopup', {
            type: 'error',
            header: i18n.t('panel.settings.ocio.failed'),
            message: error.message ?? `${error}`
        });
    }

    // load a config into the module. The previous one stays if it fails
    private load(source: OcioSource, display: string, view: string) {
        const { generation } = this;
        const run = async () => {
            const module = (this.module ??= await loadModule());
            if (generation !== this.generation) return;
            let error: string;
            if ('builtin' in source) {
                error = module.loadBuiltin(source.builtin);
            } else {
                // a folder of its own, so no file of an earlier config is found
                const root = `/config${this.mounts++}`;
                for (const { path, data } of source.files) {
                    const full = `${root}/${path}`;
                    module.FS.mkdirTree(full.slice(0, full.lastIndexOf('/')));
                    module.FS.writeFile(full, data);
                }
                error = module.loadFile(`${root}/${source.entry}`);
            }
            if (error) throw new Error(error);
            this.source = source;
            this.info = module.describe();
            this.select(display, view);
            this.changed();
        };
        const result = this.queue.then(run);
        this.queue = result.catch((): void => undefined);
        return result;
    }

    // switch to another config, from the ui
    private async change(source: OcioSource) {
        try {
            await this.load(source, '', '');
        } catch (error) {
            this.report(error);
            // put the ui back to the config still in use
            this.events.fire('ocio.changed');
        }
    }

    private setFiles(files: OcioFile[]) {
        // the config closest to the top of the folder
        const depth = (path: string) => path.split('/').length;
        const entry = files.filter((f) => CONFIG_FILE.test(f.path)).sort((a, b) => depth(a.path) - depth(b.path))[0];
        if (entry) {
            return this.change({ entry: entry.path, files });
        }
        this.report(new Error(i18n.t('panel.settings.ocio.no-config')));
        this.events.fire('ocio.changed');
    }

    // load the config once the tone mapping asks for it
    async enable() {
        if (!this.enabled || this.info) return;
        try {
            await this.load(this.source, this.display, this.view);
        } catch (error) {
            this.report(error);
            this.events.fire('camera.setTonemapping', 'linear');
        }
    }

    // back to the defaults, for a new scene
    reset() {
        this.generation++;
        this.source = DEFAULT_SOURCE;
        this.display = '';
        this.view = '';
        this.info = null;
        this.changed();
    }

    // for the document; undefined when it doesn't use a config
    serialize(): OcioSettings | undefined {
        const { source, display, view } = this;
        if ('builtin' in source) {
            return this.enabled ? { builtin: source.builtin, display, view } : undefined;
        }
        return { entry: source.entry, files: source.files.map((f) => f.path), display, view };
    }

    // the files serialize() names
    get files() {
        return 'files' in this.source ? this.source.files : [];
    }

    // take a document's config, ahead of its tone mapping
    async restore(settings: OcioSettings, toneMapping: string, readFile: (path: string) => Promise<Uint8Array>) {
        this.generation++;
        if (settings.entry) {
            const files: OcioFile[] = [];
            for (const path of settings.files) {
                files.push({ path, data: await readFile(path) });
            }
            this.source = { entry: settings.entry, files };
        } else {
            this.source = { builtin: settings.builtin };
        }
        this.display = settings.display;
        this.view = settings.view;
        this.info = null;
        if (toneMapping === 'ocio') {
            await this.load(this.source, this.display, this.view);
        }
    }
}

// read a file list from an input element as a config's files. Paths are relative
// to the picked folder; files picked on their own have only a name
const readOcioFiles = (list: Iterable<File>): Promise<OcioFile[]> => {
    const files = Array.from(list).filter((file) => OCIO_FILE.test(file.name));
    return Promise.all(
        files.map(async (file) => ({
            path: file.webkitRelativePath.split('/').slice(1).join('/') || file.name,
            data: new Uint8Array(await file.arrayBuffer())
        }))
    );
};

export { Ocio, BUILTIN_CONFIGS, readOcioFiles };
export type { OcioSettings };
