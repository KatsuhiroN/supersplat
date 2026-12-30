#!/usr/bin/env bash
# Rebuild static/lib/ocio from the official OpenColorIO sources.
#
#   source /path/to/emsdk/emsdk_env.sh
#   scripts/ocio/build.sh [build directory]
#
# Needs emscripten (last built with the version in static/lib/ocio/VERSION),
# cmake, ninja and git. OpenColorIO's cmake fetches its own dependencies.
set -euo pipefail

OCIO_VERSION=2.6.0
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
out="$here/../../static/lib/ocio"
work="${1:-$(mktemp -d)}"
mkdir -p "$work" "$out"
work="$(cd "$work" && pwd)"

if [ ! -d "$work/OpenColorIO" ]; then
    git clone --depth 1 -b "v$OCIO_VERSION" https://github.com/AcademySoftwareFoundation/OpenColorIO "$work/OpenColorIO"
fi

# zlib's own tests don't link under emscripten
sed -i 's/set(ZLIB_CMAKE_ARGS$/set(ZLIB_CMAKE_ARGS -DZLIB_BUILD_TESTING=OFF/' \
    "$work/OpenColorIO/share/cmake/modules/install/InstallZLIB.cmake"

# the environment, not CMAKE_CXX_FLAGS, so the dependencies' own builds get them too
export CFLAGS="-Oz -fwasm-exceptions"
export CXXFLAGS="-Oz -fwasm-exceptions"

emcmake cmake -S "$work/OpenColorIO" -B "$work/out" -G Ninja \
    -DCMAKE_BUILD_TYPE=MinSizeRel \
    -DCMAKE_INSTALL_PREFIX="$work/install" \
    -DBUILD_SHARED_LIBS=OFF \
    -DOCIO_INSTALL_EXT_PACKAGES=ALL \
    -DOCIO_BUILD_APPS=OFF \
    -DOCIO_BUILD_TESTS=OFF \
    -DOCIO_BUILD_GPU_TESTS=OFF \
    -DOCIO_BUILD_PYTHON=OFF \
    -DOCIO_BUILD_DOCS=OFF \
    -DOCIO_USE_SIMD=OFF
cmake --build "$work/out" --target install

mapfile -t libs < <(find "$work/install" "$work/out/ext" -name '*.a' | sort -u)
em++ -Oz -fwasm-exceptions -std=c++17 -I"$work/install/include" "$here/binding.cpp" \
    -Wl,--start-group "${libs[@]}" -Wl,--end-group \
    -lembind \
    -sMODULARIZE -sEXPORT_NAME=createOcioModule -sENVIRONMENT=web,node \
    -sALLOW_MEMORY_GROWTH -sSTACK_SIZE=1MB \
    -sEXPORTED_FUNCTIONS=_malloc,_free -sEXPORTED_RUNTIME_METHODS=FS,HEAPF32 \
    -o "$out/ocio.js"

cp "$work/OpenColorIO/LICENSE" "$out/LICENSE"
cat "$work/OpenColorIO/THIRD-PARTY.md" > "$out/THIRD-PARTY.md"
echo "OpenColorIO $OCIO_VERSION, $(emcc --version | head -1)" > "$out/VERSION"
ls -la "$out"
