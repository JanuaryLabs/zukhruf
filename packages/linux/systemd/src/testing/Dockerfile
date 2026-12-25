# A machine whose first process is systemd, with Node.js and the user `runner`,
# whose own manager starts at boot. BASE is a Debian or an Ubuntu, and NODE a
# Node.js image; both are pinned by digest. ARCHIVE is the snapshot of the
# distribution's archive on one day, where the packages come from.
ARG BASE
ARG NODE
FROM ${NODE} AS node
RUN node -e 'fs.writeFileSync("/ca.pem", tls.rootCertificates.join("\n"))'

FROM ${BASE}
ARG ARCHIVE
# snapshot.ubuntu.com answers only on HTTPS, and no base has a CA certificate, so
# apt takes those of Node.js. A Debian snapshot is older than the time that its
# Release is valid.
# The server of ssh is for `--host=`. Its install makes host keys and starts it at
# each boot. A test makes the keys and starts it, so no layer holds a key, and a
# boot with no key does not fail. After a refused login, sshd drops the next
# connections from that address for some seconds, unless the penalties are off.
COPY --from=node /ca.pem /etc/apt/ca.pem
RUN sed -i "s|^URIs: .*|URIs: ${ARCHIVE}|" /etc/apt/sources.list.d/*.sources \
 && echo 'Acquire::https::CAInfo "/etc/apt/ca.pem";' > /etc/apt/apt.conf.d/ca \
 && apt-get -o Acquire::Check-Valid-Until=false -o Acquire::Retries=5 update \
 && DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::Retries=5 install --yes --no-install-recommends \
      systemd systemd-sysv dbus dbus-user-session libpam-systemd libatomic1 libstdc++6 \
      openssh-client openssh-server \
 && rm -f /etc/ssh/ssh_host_* /etc/systemd/system/multi-user.target.wants/ssh.service /etc/systemd/system/sockets.target.wants/ssh.socket \
 && echo 'PerSourcePenalties no' > /etc/ssh/sshd_config.d/no-penalties.conf \
 && rm -rf /var/lib/apt/lists/*
COPY --from=node /usr/local/bin/node /usr/local/bin/node
# These units set up a kernel or a console, and the container has the kernel of
# its host. A unit that fails makes the state `degraded`, and no test starts.
RUN cd /etc/systemd/system \
 && for unit in systemd-sysctl.service systemd-binfmt.service systemd-modules-load.service systemd-pstore.service \
      systemd-remount-fs.service systemd-udevd.service systemd-udev-trigger.service modprobe@.service kmod-static-nodes.service \
      proc-sys-fs-binfmt_misc.automount proc-sys-fs-binfmt_misc.mount sys-kernel-debug.mount sys-kernel-tracing.mount \
      sys-kernel-config.mount sys-fs-fuse-connections.mount dev-hugepages.mount tmp.mount \
      getty.target getty@.service autovt@.service console-getty.service serial-getty@.service \
      apt-daily.timer apt-daily-upgrade.timer dpkg-db-backup.timer e2scrub_all.timer e2scrub_reap.service fstrim.timer motd-news.timer; \
    do ln -sf /dev/null "$unit"; done
RUN useradd --uid 1001 --create-home --shell /bin/bash runner \
 && mkdir -p /var/lib/systemd/linger \
 && touch /var/lib/systemd/linger/runner
ENV container=docker
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
