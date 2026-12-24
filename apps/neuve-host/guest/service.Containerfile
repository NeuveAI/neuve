# Build with the matching controller image and a directory containing install.sh and a Linux release pair.
ARG CONTROLLER
FROM ${CONTROLLER} AS install
USER 0:0
RUN install -d -o 33 -g 33 /opt/neuve/service
USER 33:33
COPY install.sh SHA256SUMS neuve-linux-x64.tar.gz neuve-ace-linux-x64.tar.gz /tmp/release/
RUN cd /tmp/release && HOME=/tmp sh install.sh --prefix /opt/neuve/service \
    --archive /tmp/release/neuve-linux-x64.tar.gz --ace-archive /tmp/release/neuve-ace-linux-x64.tar.gz \
    --checksums /tmp/release/SHA256SUMS --no-modify-path --no-skills --no-agent --with ace && \
    jq -e --arg rev "$(cat /opt/neuve/guest/revision)" \
      '($rev | length) > 0 and .commit == $rev and .dirty == false' /opt/neuve/service/lib/neuve/release.json && \
    chmod -R a+rX,go-w /opt/neuve/service

FROM ${CONTROLLER}
COPY --from=install --chown=0:0 /opt/neuve/service/ /opt/neuve/service/
USER 33:33
ENV HOME=/state PATH=/opt/neuve/service/bin:${PATH} NEUVE_AGENT_POOL=2 NEUVE_BUDGET_DIRECTORY=/state/budget
ENTRYPOINT ["/usr/bin/tini", "--", "/opt/neuve/service/bin/neuve", "workspace", "--repo", "/state/project", "--hosted", "/run/neuve/hosted.json", "--profile", "local", "--user", "service", "--port", "0"]
