# SQL Server 2025 CU11 by digest, with the mssql-server-fts package of its
# version, 17.0.5065.9: the label com.microsoft.version of this digest. A new
# digest changes this file, and the hash of this file is in the tag of the
# built image (ADR 0051).
FROM mcr.microsoft.com/mssql/server:2025-CU11-ubuntu-24.04@sha256:05644dad1266ca3d445d1e8f6d2ebb9a6a03df9a39376e0f7b48917356dca9d9
USER root
RUN set -eux; \
    . /etc/os-release; \
    wget -qO /etc/apt/keyrings/microsoft.asc https://packages.microsoft.com/keys/microsoft.asc; \
    echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/microsoft.asc] https://packages.microsoft.com/ubuntu/${VERSION_ID}/mssql-server-2025 ${VERSION_CODENAME} main" > /etc/apt/sources.list.d/mssql-server.list; \
    apt-get update; \
    cd /tmp; \
    apt-get download "mssql-server-fts=17.0.5065.9-*"; \
    dpkg --ignore-depends=mssql-server -i mssql-server-fts_*.deb; \
    rm -f mssql-server-fts_*.deb /etc/apt/sources.list.d/mssql-server.list; \
    rm -rf /var/lib/apt/lists/*
USER mssql
