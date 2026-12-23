# Emscripten for linking the WebAssembly kernel; see build.sh. The version must be the one that
# built the Lean package (its share/lean/wasm/BUILD-INFO.txt), which link.sh checks.
FROM emscripten/emsdk:6.0.13@sha256:fb7864e398acfda863dfcea78b8bc8adad359fa60c6a0bbeb845931de64aa68a

# zstd unpacks the Lean package (.tar.zst)
RUN apt-get update \
    && apt-get install -y --no-install-recommends zstd \
    && rm -rf /var/lib/apt/lists/*
