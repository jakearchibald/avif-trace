# Builds the tracing AV1 decoder: libaom (patched, see patches/libaom.patch)
# plus trace.c, as an ES module + wasm for the browser and Node (tests).
#
#   make           fetch, patch and build
#   make patch     regenerate patches/libaom.patch from the working tree
#                  (src/libaom is a git repo whose first commit is upstream)
#   make clean     remove build outputs (keeps the source tree)

LIBAOM_VERSION = v3.15.3
LIBAOM_URL = https://aomedia.googlesource.com/aom/+archive/$(LIBAOM_VERSION).tar.gz

SRC_DIR := src/libaom
BUILD_DIR := build/libaom
PATCH := patches/libaom.patch
# Named after the pin, so a version bump re-fetches.
STAMP := src/.fetched-$(LIBAOM_VERSION)

OUT_JS := trace.js
OUT_WASM := trace.wasm
LIBAOM := $(BUILD_DIR)/libaom.a

# Flags live here, so rebuild when this file changes.
MAKEFILE_DEPS := Makefile

all: $(OUT_JS)

$(STAMP):
	rm -rf $(SRC_DIR)
	mkdir -p $(SRC_DIR)
	curl -sfL $(LIBAOM_URL) | tar xz -C $(SRC_DIR)
	cd $(SRC_DIR) && git init -q && git add -A && \
		git -c user.name=build -c user.email=build@localhost commit -qm upstream
	cd $(SRC_DIR) && git apply ../../$(PATCH)
	touch $@

patch:
	cd $(SRC_DIR) && git add -A && git diff --cached HEAD > ../../$(PATCH)

# Decoder only, single-threaded, plain C (wasm has no libaom SIMD paths, but
# -msimd128 lets clang autovectorise).
$(LIBAOM): $(STAMP) $(MAKEFILE_DEPS) $(shell find $(SRC_DIR) -name '*.[ch]' 2>/dev/null)
	emcmake cmake -S $(SRC_DIR) -B $(BUILD_DIR) \
		-DCMAKE_BUILD_TYPE=Release \
		-DCMAKE_C_FLAGS="-O3 -msimd128" \
		-DENABLE_CCACHE=0 \
		-DAOM_TARGET_CPU=generic \
		-DENABLE_DOCS=0 \
		-DENABLE_TESTS=0 \
		-DENABLE_EXAMPLES=0 \
		-DENABLE_APPS=0 \
		-DENABLE_TOOLS=0 \
		-DCONFIG_ACCOUNTING=1 \
		-DCONFIG_INSPECTION=1 \
		-DCONFIG_TRACE=1 \
		-DCONFIG_MULTITHREAD=0 \
		-DCONFIG_RUNTIME_CPU_DETECT=0 \
		-DCONFIG_AV1_ENCODER=0 \
		-DCONFIG_WEBM_IO=0
	$(MAKE) -C $(BUILD_DIR) aom

$(OUT_JS): trace.c $(LIBAOM) $(MAKEFILE_DEPS)
	emcc trace.c $(LIBAOM) -o $(OUT_JS) \
		-O3 -msimd128 \
		-I$(SRC_DIR) -I$(BUILD_DIR) \
		-sMODULARIZE=1 -sEXPORT_ES6=1 -sEXPORT_NAME=createTraceModule \
		-sENVIRONMENT=web,worker,node \
		-sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=4GB \
		-sEXPORTED_FUNCTIONS=_malloc,_free \
		-sEXPORTED_RUNTIME_METHODS=HEAPU8,HEAP32,UTF8ToString \
		-sFILESYSTEM=0 \
		-sSTACK_SIZE=1MB

clean:
	rm -rf build $(OUT_JS) $(OUT_WASM)

.PHONY: all patch clean
