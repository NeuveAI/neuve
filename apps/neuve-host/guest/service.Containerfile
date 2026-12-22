# Build with the matching controller image and a directory containing install.sh and a Linux release pair.
ARG CONTROLLER
FROM ${CONTROLLER} AS install
COPY install.sh SHA256SUMS neuve-linux-x64.tar.gz neuve-ace-linux-x64.tar.gz /tmp/release/
RUN cd /tmp/release && HOME=/tmp sh install.sh --prefix /tmp/service \
    --archive /tmp/release/neuve-linux-x64.tar.gz --ace-archive /tmp/release/neuve-ace-linux-x64.tar.gz \
    --checksums /tmp/release/SHA256SUMS --no-modify-path --no-skills --no-agent --with ace && \
    chmod -R a+rX,go-w /tmp/service

FROM ${CONTROLLER}
COPY --from=install --chown=0:0 /tmp/service/ /opt/neuve/service/
USER 33:33
ENV HOME=/state PATH=/opt/neuve/service/bin:${PATH} NEUVE_AGENT_POOL=2 NEUVE_BUDGET_DIRECTORY=/state/budget
ENTRYPOINT ["/usr/bin/tini", "--", "/opt/neuve/service/bin/neuve", "workspace", "--repo", "/state/project", "--hosted", "/run/neuve/hosted.json", "--profile", "local", "--user", "service", "--port", "0"]
