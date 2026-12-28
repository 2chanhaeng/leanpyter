# Node.js to run the WebAssembly `lean.js`, and the native Lake of the same Lean release to drive
# it; see ../libs.sh. Lake is not built for WebAssembly, so the official release's Lake runs here
# with `lean.js` as its `lean`.
FROM emscripten/emsdk:6.0.13@sha256:fb7864e398acfda863dfcea78b8bc8adad359fa60c6a0bbeb845931de64aa68a

# rsync copies the project into the work directory, git lets Lake read the packages' revisions,
# and zstd unpacks the Lean package (.tar.zst)
RUN apt-get update \
    && apt-get install -y --no-install-recommends rsync git ca-certificates curl zstd \
    && rm -rf /var/lib/apt/lists/*

# The toolchain of the project's lean-toolchain file, e.g. leanprover/lean4:v4.37.1
ARG LEAN_TOOLCHAIN
ENV ELAN_HOME=/opt/elan
RUN curl -fsSL --proto '=https' https://elan.lean-lang.org/elan-init.sh -o /tmp/elan-init.sh \
    && sh /tmp/elan-init.sh -y --no-modify-path --default-toolchain none \
    && rm /tmp/elan-init.sh \
    && /opt/elan/bin/elan toolchain install "$LEAN_TOOLCHAIN" \
    && ln -s "$(/opt/elan/bin/elan run "$LEAN_TOOLCHAIN" lean --print-prefix)" /opt/lean-native \
    && chmod -R a+rX /opt/elan
