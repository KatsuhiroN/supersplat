// The part of OpenColorIO the editor uses, as a wasm module: load a config, list
// what it offers, and evaluate a display / view transform over a buffer of colours.
// See src/ocio.ts for the caller and build.sh for the build.
#include <OpenColorIO/OpenColorIO.h>
#include <emscripten/bind.h>

#include <cstdint>
#include <string>

namespace OCIO = OCIO_NAMESPACE;
using emscripten::val;

namespace {

OCIO::ConstConfigRcPtr config;

// run fn, returning what went wrong, or an empty string
template <typename Fn> std::string attempt(Fn fn) {
    try {
        fn();
        return "";
    } catch (const std::exception &e) {
        return e.what()[0] ? e.what() : "unknown OpenColorIO error";
    }
}

void adopt(const OCIO::ConstConfigRcPtr &loaded) {
    loaded->validate();
    config = loaded;
}

std::string loadBuiltin(const std::string &name) {
    return attempt([&] { adopt(OCIO::Config::CreateFromBuiltinConfig(name.c_str())); });
}

// a config.ocio or an .ocioz archive in the module's file system
std::string loadFile(const std::string &path) {
    return attempt([&] {
        OCIO::ClearAllCaches();
        adopt(OCIO::Config::CreateFromFile(path.c_str()));
    });
}

val describe() {
    val result = val::object();
    val displays = val::array();
    for (int d = 0; d < config->getNumDisplays(); ++d) {
        const char *display = config->getDisplay(d);
        val views = val::array();
        for (int v = 0; v < config->getNumViews(display); ++v) {
            views.call<void>("push", std::string(config->getView(display, v)));
        }
        val entry = val::object();
        entry.set("name", std::string(display));
        entry.set("views", views);
        entry.set("defaultView", std::string(config->getDefaultView(display)));
        displays.call<void>("push", entry);
    }
    val spaces = val::array();
    for (int i = 0; i < config->getNumColorSpaces(); ++i) {
        spaces.call<void>("push", std::string(config->getColorSpaceNameByIndex(i)));
    }
    result.set("displays", displays);
    result.set("defaultDisplay", std::string(config->getDefaultDisplay()));
    result.set("colorSpaces", spaces);
    return result;
}

// the config's own name for a colour space, alias or role; empty if it has none
std::string canonicalName(const std::string &name) {
    const auto space = config->getColorSpace(name.c_str());
    return space ? space->getName() : "";
}

// whether a colour space holds scene-linear values, which run well past 1
bool isLinear(const std::string &name) {
    return config->isColorSpaceLinear(name.c_str(), OCIO::REFERENCE_SPACE_SCENE);
}

// transform `count` rgb float triples in place
std::string apply(const std::string &space, const std::string &display, const std::string &view, uintptr_t rgb,
                  int count) {
    return attempt([&] {
        auto transform = OCIO::DisplayViewTransform::Create();
        transform->setSrc(space.c_str());
        transform->setDisplay(display.c_str());
        transform->setView(view.c_str());
        const auto cpu = config->getProcessor(transform)->getDefaultCPUProcessor();
        OCIO::PackedImageDesc image(reinterpret_cast<float *>(rgb), count, 1, 3);
        cpu->apply(image);
    });
}

} // namespace

EMSCRIPTEN_BINDINGS(ocio) {
    emscripten::function("loadBuiltin", &loadBuiltin);
    emscripten::function("loadFile", &loadFile);
    emscripten::function("describe", &describe);
    emscripten::function("canonicalName", &canonicalName);
    emscripten::function("isLinear", &isLinear);
    emscripten::function("apply", &apply);
}
