# qorax-sandbox-python: the image the local Docker backend runs untrusted analysis code in.
#
#   pnpm sandbox:build-image        (docker build -t qorax-sandbox-python packages/sandbox)
#
# Libraries are installed here, at build time, from a hash-checked lock. Nothing is
# installed at run time: containers start with --network none, a read-only root
# filesystem and uid 65534, so they could not install anything anyway.
FROM python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64

ENV PYTHONDONTWRITEBYTECODE=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PIP_NO_CACHE_DIR=1

COPY python/requirements.txt /opt/qorax/requirements.txt

# Wheels only, every file checked against the lock's sha256 hashes.
RUN pip install --root-user-action=ignore --require-hashes --only-binary=:all: --no-deps -r /opt/qorax/requirements.txt

# Build matplotlib's font cache once, so each run copies it instead of rebuilding it.
RUN MPLCONFIGDIR=/opt/qorax/mplcache MPLBACKEND=Agg python -c "import matplotlib.pyplot" \
 && chmod -R a+rX /opt/qorax

# No package tooling at run time.
RUN pip uninstall -y --root-user-action=ignore pip setuptools wheel

ENV MPLBACKEND=Agg \
    QORAX_MPL_CACHE=/opt/qorax/mplcache

# nobody:nogroup. The backend passes --user 65534:65534 as well.
USER 65534:65534
WORKDIR /tmp
